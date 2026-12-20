//! Resolve ChatGPT file parameters here. Never forward a signed URL to a
//! workspace, include it in a result, or expose it through a reqwest error.
use base64::prelude::*;
use devspace_executor::CHUNK_BYTES;
use reqwest::{Client, StatusCode, header, redirect};
use serde_json::{Map, Value, json};
use std::time::Duration;
use url::Url;

fn attachment_url(input: &str, blob_accounts: &str) -> Result<Url, String> {
    let url = Url::parse(input).map_err(|_| "Invalid attachment URL")?;
    let invalid = "Expected an HTTPS OpenAI attachment. Otherwise use dataBase64.";
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid.into());
    }
    let host = url.host_str().ok_or(invalid)?;
    if host == "files.openai.com" || host.ends_with(".oaiusercontent.com") {
        return Ok(url);
    }

    // ChatGPT also delivers fileParams as regional Azure Blob read links.
    // Azure account names are customer-chosen, so pin each account explicitly.
    let account = host
        .strip_suffix(".blob.core.windows.net")
        .filter(|s| {
            s.starts_with("oai")
                && s.len() <= 24
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
        .ok_or(invalid)?;
    if !blob_accounts.split(',').any(|name| name.trim() == account) {
        return Err(format!(
            "Attachment storage account {account} is not enabled on this gateway. Use dataBase64."
        ));
    }
    let param = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value)
    };
    if param("sp").as_deref() != Some("r")
        || param("se").is_none_or(|value| value.is_empty())
        || param("sig").is_none_or(|value| value.is_empty())
    {
        return Err("Expected a signed read link. Supply a fresh file reference.".into());
    }
    Ok(url)
}

pub async fn prepare(args: &mut Map<String, Value>, file: Value) -> Result<(), String> {
    if args.contains_key("dataBase64")
        || args.contains_key("final")
        || args.get("action").is_some_and(|a| a != "transfer")
    {
        return Err("Pass file alone for attachment data. Omit file for status or abort.".into());
    }
    let id = file["file_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("Missing attachment ID")?;
    let accounts = std::env::var("DEVSPACE_CHATGPT_BLOB_ACCOUNTS").unwrap_or_default();
    let url = attachment_url(file["download_url"].as_str().unwrap_or_default(), &accounts)?;
    let start = args
        .get("offset")
        .map_or(Some(0), Value::as_u64)
        .filter(|n| *n <= 9007199254740991)
        .ok_or("Invalid offset")?;
    let last = start + CHUNK_BYTES as u64 - 1;
    let mut response = Client::builder()
        .redirect(redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "Cannot initialize attachment download")?
        .get(url)
        .header(header::RANGE, format!("bytes={start}-{last}"))
        .send()
        .await
        .map_err(|_| "Could not fetch attachment. Supply a fresh file reference.")?;
    let range = match response.status() {
        StatusCode::OK if start == 0 => None,
        StatusCode::PARTIAL_CONTENT => {
            let value = response.headers().get(header::CONTENT_RANGE).and_then(|h|h.to_str().ok()).unwrap_or_default();
            Some(parse_range(value,start).ok_or("Invalid attachment range")?)
        }
        _ => return Err("Attachment unavailable or range unsupported. Retry with a fresh file reference or dataBase64.".into())
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Attachment download interrupted")?
    {
        if bytes.len() + chunk.len() > CHUNK_BYTES {
            return Err("Attachment server ignored the byte range. Use dataBase64 chunks.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if range.is_some_and(|(len, _)| len != bytes.len() as u64) {
        return Err("Incomplete attachment chunk".into());
    }
    args.insert("sourceId".into(), json!(id));
    args.insert("dataBase64".into(), json!(BASE64_STANDARD.encode(bytes)));
    args.insert("final".into(), json!(range.is_none_or(|(_, done)| done)));
    Ok(())
}

fn parse_range(value: &str, start: u64) -> Option<(u64, bool)> {
    let (interval, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (from, to) = interval.split_once('-')?;
    let end = to.parse::<u64>().ok()?;
    let total = total.parse::<u64>().ok()?;
    if from.parse::<u64>().ok()? != start
        || end < start
        || end >= total
        || end - start >= CHUNK_BYTES as u64
    {
        return None;
    }
    Some((end - start + 1, end + 1 == total))
}

#[test]
fn accepts_signed_chatgpt_blob_references_only() {
    let signed = "sp=r&se=expiry&sig=example";
    let host = "oaisdmntpreus2.blob.core.windows.net";
    let allowed = "oaianother, oaisdmntpreus2";
    let link = format!("https://{host}/files/test?{signed}");
    assert!(attachment_url(&link, allowed).is_ok());
    for accounts in ["", "*", "oaisdmntpreus20"] {
        let err = attachment_url(&link, accounts).unwrap_err();
        assert!(err.contains("oaisdmntpreus2"));
        assert!(!err.contains("example"));
    }
    for other in [
        "unrelated.blob.core.windows.net",
        "oaisdmntprunlisted.blob.core.windows.net",
        "oaisdmntpr.blob.core.windows.net",
        "oaisdmntpreus2.extra.blob.core.windows.net",
        "oaisdmntpreus2.blob.core.windows.net.example.org",
        "oaisdmntprtoolongforanaccount.blob.core.windows.net",
    ] {
        assert!(attachment_url(&format!("https://{other}/files/test?{signed}"), allowed).is_err());
    }
    for query in [
        "",
        "sig=&sp=r&se=expiry",
        "sig=example&sp=w&se=expiry",
        "sig=example&sp=r",
    ] {
        let err =
            attachment_url(&format!("https://{host}/files/test?{query}"), allowed).unwrap_err();
        assert!(!err.contains("example"));
    }
}

#[test]
fn accepts_only_attachment_origins_and_matching_bounded_ranges() {
    assert!(attachment_url("https://files.oaiusercontent.com/a?sig=private", "").is_ok());
    for url in [
        "http://files.openai.com/a",
        "https://files.openai.com.evil.test",
        "https://127.0.0.1",
        "https://user@files.openai.com",
        "https://files.openai.com:444/",
    ] {
        assert!(attachment_url(url, "").is_err());
    }
    assert_eq!(parse_range("bytes 3-5/7", 3), Some((3, false)));
    assert_eq!(parse_range("bytes 3-6/7", 3), Some((4, true)));
    for bad in [
        "bytes 0-5/7",
        "bytes 3-7/7",
        "bytes 3-2/7",
        "bytes 3-999999/1000000",
        "bytes 3-4/*",
    ] {
        assert_eq!(parse_range(bad, 3), None);
    }
}
