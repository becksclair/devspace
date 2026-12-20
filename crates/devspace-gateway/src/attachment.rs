//! Resolve ChatGPT file parameters here. Never forward a signed URL to a
//! workspace, include it in a result, or expose it through a reqwest error.
use base64::prelude::*;
use devspace_executor::CHUNK_BYTES;
use reqwest::{Client, StatusCode, header, redirect};
use serde_json::{Map, Value, json};
use std::time::Duration;
use url::Url;

fn attachment_url(input: &str) -> Result<Url, String> {
    let url = Url::parse(input).map_err(|_| "Invalid attachment URL")?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.host_str().is_some_and(|host| {
            host == "files.openai.com"
                || host == "files.oaiusercontent.com"
                || host.ends_with(".oaiusercontent.com")
        })
    {
        return Err("Expected an HTTPS OpenAI attachment. Otherwise use dataBase64.".into());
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
    let url = attachment_url(file["download_url"].as_str().unwrap_or_default())?;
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
fn accepts_only_attachment_origins_and_matching_bounded_ranges() {
    assert!(attachment_url("https://files.oaiusercontent.com/a?sig=private").is_ok());
    for url in [
        "http://files.openai.com/a",
        "https://files.openai.com.evil.test",
        "https://127.0.0.1",
        "https://user@files.openai.com",
        "https://files.openai.com:444/",
    ] {
        assert!(attachment_url(url).is_err());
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
