use super::*;
use axum::{Router, http::HeaderMap, routing::get};
use devspace_executor::{Config, Executor};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio_util::sync::CancellationToken;

fn fixture(start: usize, len: usize) -> Vec<u8> {
    (start..start + len).map(|i| (i % 251) as u8).collect()
}

fn hex(hash: Sha256) -> String {
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

async fn call(ex: &Executor, tool: &str, args: Value) -> Value {
    let reply = ex
        .execute(tool, args, "test", CancellationToken::new())
        .await
        .unwrap();
    assert_ne!(reply["isError"], true, "{reply}");
    reply["structuredContent"].clone()
}

async fn round_trip(size: usize) {
    let fetched = Arc::new(AtomicUsize::new(0));
    let count = fetched.clone();
    let app = Router::new().route(
        "/",
        get(move |headers: HeaderMap| async move {
            let (from, to) = headers[header::RANGE]
                .to_str()
                .unwrap()
                .strip_prefix("bytes=")
                .unwrap()
                .split_once('-')
                .unwrap();
            let start = from.parse::<usize>().unwrap();
            let end = to.parse::<usize>().unwrap().min(size - 1);
            assert!(end - start < CHUNK_BYTES);
            count.fetch_add(end - start + 1, Ordering::Relaxed);
            (
                StatusCode::PARTIAL_CONTENT,
                [(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))],
                fixture(start, end - start + 1),
            )
        }),
    );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = socket.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("workspace");
    std::fs::create_dir(&root).unwrap();
    let mut config = Config::from_machine(
        &json!({
            "stateDir":dir.path().join("state"),"worktreeRoot":dir.path().join("trees"),
            "allowedRoots":[root]
        }),
        &[],
    )
    .unwrap();
    config.skills_enabled = false;
    let ex = Executor::new(config).unwrap();
    let ws = call(&ex, "open_workspace", json!({"path":root})).await;
    let base = json!({"workspaceId":ws["workspaceId"],"path":"media.bin"});
    let mut expected = Sha256::new();
    for start in (0..size).step_by(CHUNK_BYTES) {
        expected.update(fixture(start, CHUNK_BYTES.min(size - start)));
    }
    let expected = hex(expected);
    for tool in ["upload_file", "download_file"] {
        let mut args = base.clone();
        let mut hash = Sha256::new();
        for start in (0..size).step_by(CHUNK_BYTES) {
            if tool == "upload_file" {
                assert!(!root.join("media.bin").exists());
                if start == 0 {
                    args["sha256"] = json!(expected);
                }
                let url = Url::parse(&format!("http://{origin}/?ref={start}")).unwrap();
                prepare_range(args.as_object_mut().unwrap(), &format!("ref-{start}"), url)
                    .await
                    .unwrap();
            }
            let mut reply = call(&ex, tool, args).await;
            if tool == "download_file" {
                let bytes = BASE64_STANDARD
                    .decode(reply["dataBase64"].as_str().unwrap())
                    .unwrap();
                assert_eq!(bytes, fixture(start, (size - start).min(CHUNK_BYTES)));
                hash.update(bytes);
            }
            let end = (start + CHUNK_BYTES).min(size);
            if end == size {
                assert_eq!(reply["sha256"], expected);
                if tool == "download_file" {
                    assert_eq!(hex(hash), expected);
                }
                break;
            }
            args = base.clone();
            args["transferId"] = reply["transferId"].clone();
            if end == size.div_ceil(2 * CHUNK_BYTES) * CHUNK_BYTES {
                let mut status = args.clone();
                status["action"] = json!("status");
                drop(reply);
                reply = call(&ex, tool, status).await;
                println!("{tool} resumed at {}", reply["nextOffset"]);
            }
            assert_eq!(reply["nextOffset"], end);
            args["offset"] = reply["nextOffset"].clone();
        }
    }
    server.abort();
    let received = fetched.load(Ordering::Relaxed);
    assert_eq!(received, size + SAMPLE * (size.div_ceil(CHUNK_BYTES) - 1));
    println!("bytes={size} fetched={received} sha256={expected}");
}

#[tokio::test]
async fn rotated_links() {
    round_trip(2_136_099).await;
}

#[tokio::test]
#[ignore = "256 MiB disposable attachment and download scale test"]
async fn media() {
    round_trip(256 * 1024 * 1024).await;
}
