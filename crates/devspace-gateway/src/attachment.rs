//! Resolve ChatGPT file parameters here. Never forward a signed URL to a
//! workspace, include it in a result, or expose it through a reqwest error.
use base64::prelude::*;
use devspace_executor::CHUNK_BYTES;
use reqwest::{Client, StatusCode, header, redirect};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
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
    prepare_range(args, id, url).await
}

async fn prepare_range(args: &mut Map<String, Value>, id: &str, url: Url) -> Result<(), String> {
    let start = args
        .get("offset")
        .map_or(Some(0), Value::as_u64)
        .filter(|n| *n <= 9007199254740991)
        .ok_or("Invalid offset")?;
    let (bytes, total, fingerprint) =
        tokio::time::timeout(Duration::from_secs(30), fetch_chunk(url, start))
            .await
            .map_err(|_| "Attachment download timed out")??;
    args.insert("sourceFingerprint".into(), json!(fingerprint));
    args.insert("sourceId".into(), json!(id));
    args.insert("dataBase64".into(), json!(BASE64_STANDARD.encode(&bytes)));
    args.insert("final".into(), json!(start + bytes.len() as u64 == total));
    Ok(())
}

const SAMPLE: usize = 16 * 1024;

async fn fetch_chunk(url: Url, start: u64) -> Result<(Vec<u8>, u64, String), String> {
    let client = Client::builder()
        .redirect(redirect::Policy::none())
        .build()
        .map_err(|_| "Cannot initialize attachment download")?;
    let (bytes, total) = fetch_range(&client, &url, start, CHUNK_BYTES).await?;
    // Host IDs, signed URLs and ETags may rotate when ChatGPT materializes
    // generated files. A small fixed probe catches unrelated sources early.
    let digest = if start == 0 && (bytes.len() >= SAMPLE || bytes.len() as u64 == total) {
        Sha256::digest(&bytes[..bytes.len().min(SAMPLE)])
    } else {
        let (sample, size) = fetch_range(&client, &url, 0, SAMPLE).await?;
        if size != total || sample.len() as u64 != total.min(SAMPLE as u64) {
            return Err("Upload source changed".into());
        }
        Sha256::digest(sample)
    };
    let fingerprint = format!("{total}:{}", BASE64_STANDARD.encode(digest));
    Ok((bytes, total, fingerprint))
}

async fn fetch_range(
    client: &Client,
    url: &Url,
    start: u64,
    limit: usize,
) -> Result<(Vec<u8>, u64), String> {
    let last = start + limit as u64 - 1;
    let mut response = client
        .get(url.clone())
        .header(header::RANGE, format!("bytes={start}-{last}"))
        .send()
        .await
        .map_err(|_| "Could not fetch attachment. Supply a fresh file reference.")?;
    // Azure can return 416 for the first byte of an empty blob. Check the
    // blob length independently of the size of the error response.
    if start == 0 && response.status() == StatusCode::RANGE_NOT_SATISFIABLE {
        let head = client
            .head(url.clone())
            .send()
            .await
            .map_err(|_| "Could not verify attachment size")?;
        if head.status() == StatusCode::OK
            && head
                .headers()
                .get(header::CONTENT_LENGTH)
                .is_some_and(|h| h == "0")
        {
            return Ok((Vec::new(), 0));
        }
    }

    let range = match response.status() {
        StatusCode::OK if start == 0 => None,
        StatusCode::PARTIAL_CONTENT => {
            let value = response.headers().get(header::CONTENT_RANGE)
                .and_then(|h| h.to_str().ok()).unwrap_or_default();
            Some(parse_range(value, start).ok_or("Invalid attachment range")?)
        }
        _ => return Err("Attachment unavailable or range unsupported. Retry with a fresh file reference or dataBase64.".into()),
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Attachment download interrupted")?
    {
        if bytes.len() + chunk.len() > limit {
            return Err("Attachment server ignored the byte range. Use dataBase64 chunks.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if range.is_some_and(|(len, _)| len != bytes.len() as u64) {
        return Err("Incomplete attachment chunk".into());
    }
    let total = range.map_or(bytes.len() as u64, |(_, total)| total);
    Ok((bytes, total))
}

fn parse_range(value: &str, start: u64) -> Option<(u64, u64)> {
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
    Some((end - start + 1, total))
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
    assert_eq!(parse_range("bytes 3-5/7", 3), Some((3, 7)));
    assert_eq!(parse_range("bytes 3-6/7", 3), Some((4, 7)));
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

#[tokio::test]
async fn verifies_empty_attachments_after_an_unsatisfiable_first_range() {
    use axum::{Router, routing::get};

    let app = Router::new()
        .route(
            "/empty",
            get(|| async { (StatusCode::RANGE_NOT_SATISFIABLE, "error body") })
                .head(|| async { [(header::CONTENT_LENGTH, "0")] }),
        )
        .route(
            "/nonempty",
            get(|| async { StatusCode::RANGE_NOT_SATISFIABLE })
                .head(|| async { [(header::CONTENT_LENGTH, "9")] }),
        )
        .route(
            "/denied",
            get(|| async { StatusCode::RANGE_NOT_SATISFIABLE })
                .head(|| async { StatusCode::FORBIDDEN }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let empty = base.join("empty").unwrap();
    let (bytes, total, _) = fetch_chunk(empty.clone(), 0).await.unwrap();
    assert!(bytes.is_empty());
    assert_eq!(total, 0);
    assert!(fetch_chunk(empty, 1).await.is_err());
    for path in ["nonempty", "denied"] {
        assert!(fetch_chunk(base.join(path).unwrap(), 0).await.is_err());
    }
    server.abort();
}

#[cfg(test)]
mod round_trip;
