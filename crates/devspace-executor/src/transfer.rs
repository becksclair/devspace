//! Optional native node extension. A transfer belongs to one open workspace.
mod staging;
use crate::{Core, field, response, workspace::Workspace};
use anyhow::{Context, Result, ensure};
use base64::prelude::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use staging::Stage;
pub(crate) use staging::recover;
use std::{
    collections::{HashMap, VecDeque},
    fs::{File, Metadata},
    os::unix::fs::{FileExt, MetadataExt},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub const CHUNK_BYTES: usize = 512 * 1024;
pub const TRANSFER_TOOLS: [&str; 2] = ["download_file", "upload_file"];
pub const TRANSFER_VERSION: u32 = 1;
const IDLE: Duration = Duration::from_secs(30 * 60);
const MAX_PENDING: usize = 64;

// The gateway extends the public upload schema with a ChatGPT attachment,
// but only the bytes and source identity travel to an executor.
pub fn transfer_schema(name: &str) -> Value {
    let mut schema = json!({
        "type":"object", "required":["workspaceId","path"], "additionalProperties":false,
        "properties":{
            "workspaceId":{"type":"string"},
            "path":{"type":"string","minLength":1,"description":"Relative file path in the open workspace."},
            "action":{"type":"string","enum":["transfer","status","abort"]},
            "transferId":{"type":"string","minLength":1},
            "offset":{"type":"integer","minimum":0,"maximum":9007199254740991u64,"description":"Byte offset. Supply nextOffset to continue."}
        }
    });
    let props = &mut schema["properties"];
    if name == "upload_file" {
        props["dataBase64"] = json!({"type":"string","description":"Standard padded base64 of one chunk, up to 524288 decoded bytes."});
        props["final"] = json!({"type":"boolean","description":"Publish this chunk as the end of the file. Defaults to true for a single chunk."});
        props["sha256"] = json!({"type":"string","description":"Optional whole-file SHA-256 hex. Supply on any upload chunk. Verified before publication."});
        props["sourceId"] = json!({"type":"string"});
        props["sourceFingerprint"] = json!({"type":"string","minLength":1});
    } else {
        props["limit"] = json!({"type":"integer","minimum":1,"maximum":CHUNK_BYTES});
    }
    schema
}

pub(super) struct Transfers {
    pending: Mutex<HashMap<String, Entry>>,
    recent: Mutex<VecDeque<Replay>>,
    slots: Arc<Semaphore>,
}

impl Default for Transfers {
    fn default() -> Self {
        Self {
            pending: Mutex::default(),
            recent: Mutex::default(),
            slots: Arc::new(Semaphore::new(MAX_PENDING)),
        }
    }
}

struct Transfer {
    _slot: OwnedSemaphorePermit,
    stage: Option<Stage>,
    path: PathBuf,
    upload: bool,
    source: Option<String>,
    source_fingerprint: Option<String>,
    expected: Option<String>,
    file: File,
    original: Metadata,
    offset: u64,
    hash: Sha256,
}

struct Entry {
    workspace: String,
    input: String,
    upload: bool,
    touched: Instant,
    state: Option<Transfer>,
}

struct Replay {
    id: String,
    key: Entry,
    offset: u64,
    limit: Value,
    reply: Value,
}

impl Entry {
    fn matches(&self, w: &Workspace, input: &str, upload: bool) -> bool {
        self.workspace == w.id
            && self.input == input
            && self.upload == upload
            && self.touched.elapsed() < IDLE
    }
}

impl Transfers {
    pub fn close(&self, workspace: &str) {
        self.pending
            .lock()
            .unwrap()
            .retain(|_, t| t.workspace != workspace);
        self.recent
            .lock()
            .unwrap()
            .retain(|r| r.key.workspace != workspace);
    }

    pub fn expire(&self) {
        self.pending
            .lock()
            .unwrap()
            .retain(|_, t| t.touched.elapsed() < IDLE);
        self.recent
            .lock()
            .unwrap()
            .retain(|r| r.key.touched.elapsed() < Duration::from_secs(120));
    }
}

impl Core {
    pub(super) fn transfer(
        &self,
        w: &Workspace,
        tool: &str,
        a: &Value,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let upload = tool == "upload_file";
        let action = field(a, "action");
        let input = field(a, "path");
        ensure!(
            std::path::Path::new(input).is_relative() && !input.starts_with("~/"),
            "Use a workspace-relative path"
        );
        let resolve = || -> Result<PathBuf> {
            let path = w.resolve(&self.config, input, upload)?.1;
            ensure!(
                path.starts_with(&w.canonical) && path != w.canonical,
                "Transfer path outside workspace"
            );
            Ok(path)
        };
        let source = a["sourceId"].as_str().map(str::to_owned);
        let fingerprint = a["sourceFingerprint"].as_str();
        let offset = a["offset"].as_u64();
        let pending = &self.transfers.pending;
        self.transfers.expire();
        let resumed = a["transferId"].as_str();
        let (id, mut state) = if let Some(id) = resumed {
            let mut map = pending.lock().unwrap();
            let Some(entry) = map.get_mut(id).filter(|e| e.matches(w, input, upload)) else {
                if !upload
                    && !matches!(action, "abort" | "status")
                    && let Some(last) = self.transfers.recent.lock().unwrap().iter().find(|r| {
                        r.id == id
                            && r.key.matches(w, input, false)
                            && Some(r.offset) == offset
                            && r.limit == a["limit"]
                    })
                {
                    return Ok(last.reply.clone());
                }
                anyhow::bail!("Unknown or expired transfer");
            };
            if action == "abort" {
                map.remove(id);
                return Ok(response("Transfer aborted", json!({"status":"aborted"})));
            }
            let state = entry
                .state
                .as_ref()
                .context("Chunk in progress, retry or abort")?;
            if action == "status" {
                return Ok(state.progress(id, false, None));
            }
            // Generated files can receive a new host ID per call. Only a
            // checksum pinned from the outset can authorize that transition.
            if let Some(original) = &state.source_fingerprint {
                ensure!(
                    source.is_some() && fingerprint == Some(original),
                    "Upload source changed"
                );
            } else {
                ensure!(state.source == source, "Upload source changed");
            }
            ensure!(
                offset.is_some_and(|n| n == state.offset || (!upload && n < state.offset)),
                "Expected byte offset {}",
                state.offset
            );
            (id.to_owned(), entry.state.take().unwrap())
        } else {
            ensure!(
                !matches!(action, "abort" | "status") && offset.unwrap_or(0) == 0,
                "Provide transferId to resume, inspect or abort"
            );
            let slot = self
                .transfers
                .slots
                .clone()
                .try_acquire_owned()
                .context("Too many pending transfers")?;
            let path = resolve()?;
            let (stage, file) = if upload {
                let (stage, file) = Stage::new(&self.config.state, &path)?;
                (Some(stage), file)
            } else {
                (None, staging::open_source(&path)?)
            };
            let original = file.metadata()?;
            ensure!(original.is_file(), "Expected a regular file");
            (
                Uuid::new_v4().to_string(),
                Transfer {
                    _slot: slot,
                    path,
                    stage,
                    upload,
                    source_fingerprint: fingerprint
                        .filter(|_| source.is_some() && a["sha256"].is_string())
                        .map(str::to_owned),
                    source,
                    expected: None,
                    file,
                    original,
                    hash: Sha256::new(),
                    offset: 0,
                },
            )
        };

        // Keep the entry visible while the chunk is in flight. Abort removes it,
        // so only one of abort and publication can succeed.
        let result = (|| {
            ensure!(resolve()? == state.path, "Transfer path changed");
            ensure!(!cancel.is_cancelled(), "Request cancelled");
            if upload {
                let (hash, next, done) = state.write_chunk(a)?;
                if done {
                    let _guard = self.edits.lock().unwrap();
                    ensure!(resolve()? == state.path, "Destination changed");
                    let mut map = pending.lock().unwrap();
                    ensure!(
                        resumed.is_none() || map.contains_key(&id),
                        "Transfer aborted"
                    );
                    ensure!(!cancel.is_cancelled(), "Request cancelled");
                    state
                        .stage
                        .as_ref()
                        .unwrap()
                        .publish(&state.path, &state.file)?;
                    map.remove(&id);
                }
                if state.offset == CHUNK_BYTES as u64
                    && state.source.as_deref() != a["sourceId"].as_str()
                {
                    eprintln!(
                        "{}",
                        json!({"ts":crate::now(),"level":"info","event":"upload_reference_refreshed"})
                    );
                }
                state.hash = hash;
                state.offset = next;
                Ok((done, None))
            } else {
                let data = state.read_chunk(a)?;
                Ok((state.offset == state.original.len(), Some(data)))
            }
        })();
        let mut map = pending.lock().unwrap();
        if result.as_ref().is_ok_and(|(done, _)| *done && upload) {
            return Ok(state.progress(&id, true, None));
        }
        let mut entry = if resumed.is_some() {
            map.remove(&id).context("Transfer aborted")?
        } else {
            Entry {
                workspace: w.id.clone(),
                input: input.to_string(),
                upload,
                touched: Instant::now(),
                state: None,
            }
        };
        match result {
            Ok((done, data)) => {
                let reply = state.progress(&id, done, data);
                entry.touched = Instant::now();
                if !done {
                    entry.state = Some(state);
                    map.insert(id, entry);
                } else if let Some(offset) = offset
                    && resumed.is_some()
                {
                    let mut recent = self.transfers.recent.lock().unwrap();
                    if recent.len() == 16 {
                        recent.pop_front();
                    }
                    recent.push_back(Replay {
                        id,
                        key: entry,
                        offset,
                        limit: a["limit"].clone(),
                        reply: reply.clone(),
                    });
                }
                Ok(reply)
            }
            Err(error) => {
                if resumed.is_some() {
                    entry.state = Some(state);
                    map.insert(id, entry);
                }
                Err(error)
            }
        }
    }
}

impl Transfer {
    fn progress(&self, id: &str, done: bool, data: Option<String>) -> Value {
        let status = if done { "complete" } else { "pending" };
        let hash = done.then(|| crate::hex_digest(&self.hash.clone().finalize()));
        let total = if self.upload {
            done.then_some(self.offset)
        } else {
            Some(self.original.len())
        };
        let mut info = json!({
            "status":status, "nextOffset": self.offset, "transferId":(!done).then_some(id),
            "sha256":hash, "totalBytes":total
        });
        info.as_object_mut().unwrap().retain(|_, v| !v.is_null());
        let summary = info.to_string();
        info["dataBase64"] = json!(data);
        response(summary, info)
    }

    fn read_chunk(&mut self, a: &Value) -> Result<String> {
        let limit = a["limit"].as_u64().unwrap_or(CHUNK_BYTES as u64);
        let start = a["offset"].as_u64().unwrap_or(0);
        // A caller may have lost a reply. Re-read the delivered prefix without
        // feeding duplicate bytes to the running digest.
        let mut buf = vec![0; limit.min(self.original.len() - start) as usize];
        self.file.read_exact_at(&mut buf, start)?;
        let current = staging::open_source(&self.path)?.metadata()?;
        let identity = |m: &Metadata| {
            (
                m.dev(),
                m.ino(),
                m.len(),
                m.mtime(),
                m.mtime_nsec(),
                m.ctime(),
                m.ctime_nsec(),
            )
        };
        ensure!(
            identity(&current) == identity(&self.original),
            "Source changed, abort and restart the download"
        );
        let end = start + buf.len() as u64;
        ensure!(
            end >= self.offset,
            "Retry the last chunk with its original offset and limit"
        );
        if end > self.offset {
            self.hash.update(&buf[(self.offset - start) as usize..]);
            self.offset = end;
        }
        Ok(BASE64_STANDARD.encode(buf))
    }

    fn write_chunk(&mut self, a: &Value) -> Result<(Sha256, u64, bool)> {
        let encoded = a["dataBase64"]
            .as_str()
            .context("Provide file or dataBase64")?;
        ensure!(
            encoded.len() <= CHUNK_BYTES.div_ceil(3) * 4,
            "Chunk too large"
        );
        let bytes = BASE64_STANDARD.decode(encoded).context("Invalid base64")?;
        ensure!(bytes.len() <= CHUNK_BYTES, "Chunk too large");
        let done = a["final"]
            .as_bool()
            .or_else(|| a.get("transferId").is_none().then_some(true))
            .context("Specify final for a resumed upload")?;
        ensure!(done || !bytes.is_empty(), "Empty intermediate chunk");
        let mut hash = self.hash.clone();
        hash.update(&bytes);
        let supplied = a["sha256"].as_str();
        if let Some(value) = supplied {
            ensure!(
                value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()),
                "Invalid SHA-256"
            );
            ensure!(
                self.expected
                    .as_ref()
                    .is_none_or(|old| old.eq_ignore_ascii_case(value)),
                "Expected SHA-256 changed"
            );
        }
        if done && let Some(expected) = self.expected.as_deref().or(supplied) {
            ensure!(
                expected.eq_ignore_ascii_case(&crate::hex_digest(&hash.clone().finalize())),
                "Final SHA-256 mismatch"
            );
        }
        let next = self.offset + bytes.len() as u64;
        self.file.write_all_at(&bytes, self.offset)?;
        self.file.set_len(next)?;
        if !done && self.expected.is_none() {
            self.expected = supplied.map(str::to_owned);
        }
        Ok((hash, next, done))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Executor, touch_tests::fixture};
    use std::{fs, os::unix::fs::symlink};

    fn call(executor: &Executor, tool: &str, args: Value) -> Result<Value> {
        let args = crate::validate(tool, args)?;
        let result = executor
            .0
            .dispatch(tool, &args, &CancellationToken::new())?;
        Ok(result["structuredContent"].clone())
    }

    #[tokio::test]
    async fn generated_attachment_resumes_across_fresh_references() {
        let (dir, ex, _db) = fixture();
        let data = (0..2_136_099).map(|i| (i % 251) as u8).collect::<Vec<_>>();
        let expected = crate::digest(&data);
        let upload = |args| call(&ex, "upload_file", args);
        for repeat in [false, true] {
            let path = if repeat { "repeat.png" } else { "once.png" };
            let mut last = Value::Null;
            for (i, chunk) in data.chunks(CHUNK_BYTES).enumerate() {
                let mut args = json!({
                    "workspaceId":"a","path":path,"sourceId":format!("fresh-{i}"),
                    "sourceFingerprint":"same-content","dataBase64":BASE64_STANDARD.encode(chunk),
                    "final":chunk.len() < CHUNK_BYTES
                });
                if i == 0 || repeat {
                    args["sha256"] = json!(expected);
                }
                if i != 0 {
                    args["transferId"] = last["transferId"].clone();
                    args["offset"] = last["nextOffset"].clone();
                }
                last = upload(args).unwrap();
                assert_eq!(last["nextOffset"], ((i + 1) * CHUNK_BYTES).min(data.len()));
            }
            assert_eq!(last["sha256"], expected);
            assert_eq!(fs::read(dir.path().join(path)).unwrap(), data);
        }
    }

    #[tokio::test]
    async fn refreshed_references_require_a_pinned_digest_and_matching_content() {
        let (dir, ex, _db) = fixture();
        let upload = |args| call(&ex, "upload_file", args);
        let expected = crate::digest([0, 255, 3]);
        for pinned in [false, true] {
            let mut first = json!({
                "workspaceId":"a","path":"blob","sourceId":"first",
                "sourceFingerprint":"original","dataBase64":"AP8=","final":false
            });
            if pinned {
                first["sha256"] = json!(expected);
            }
            let start = upload(first).unwrap();
            let id = &start["transferId"];
            let mut args = json!({"workspaceId":"a","path":"blob","transferId":id,"offset":2,
                "sourceId":"new","sourceFingerprint":"original","dataBase64":"Aw==","final":true});
            for (key, value) in [
                ("sourceFingerprint", json!("different")),
                ("sourceFingerprint", Value::Null),
                ("sourceId", Value::Null),
                ("dataBase64", json!("BA==")),
                ("sha256", json!(crate::digest([0, 255, 4]))),
            ] {
                let mut bad = args.clone();
                if value.is_null() {
                    bad.as_object_mut().unwrap().remove(key);
                } else {
                    bad[key] = value;
                }
                assert!(upload(bad).is_err());
            }
            if !pinned {
                args["sha256"] = json!(expected);
                assert!(upload(args).is_err());
            }
            let mut ctrl =
                json!({"workspaceId":"a","path":"blob","transferId":id,"action":"status"});
            assert_eq!(upload(ctrl.clone()).unwrap()["nextOffset"], 2);
            ctrl["action"] = json!("abort");
            assert_eq!(upload(ctrl).unwrap()["status"], "aborted");
            assert!(!dir.path().join("blob").exists());
        }
    }

    #[tokio::test]
    async fn attachment_checksum_survives_resume() {
        let (dir, ex, _db) = fixture();
        let upload = |args| call(&ex, "upload_file", args);
        let expected = crate::digest([0, 255, 3]);
        let first = upload(json!({
            "workspaceId":"a","path":"blob","sourceId":"attachment",
            "dataBase64":"AP8=","final":false,"sha256":expected
        }))
        .unwrap();
        let mut last = json!({
            "workspaceId":"a","path":"blob","sourceId":"attachment",
            "transferId":first["transferId"],"offset":2,"dataBase64":"BA==","final":true
        });
        assert!(upload(last.clone()).is_err());
        last["sha256"] = json!(crate::digest([0, 255, 4]));
        assert!(upload(last.clone()).is_err());
        assert!(!dir.path().join("blob").exists());
        last.as_object_mut().unwrap().remove("sha256");
        last["dataBase64"] = json!("Aw==");
        assert_eq!(upload(last).unwrap()["sha256"], expected);
        assert_eq!(fs::read(dir.path().join("blob")).unwrap(), [0, 255, 3]);
    }

    #[tokio::test]
    async fn upload_is_private_atomic_and_retryable() {
        let (dir, ex, _db) = fixture();
        let path = dir.path().join("blob");
        let upload = |args| call(&ex, "upload_file", args);
        let start =
            upload(json!({"workspaceId":"a","path":"blob","dataBase64":"AP8=","final":false}))
                .unwrap();
        let id = &start["transferId"];
        assert_eq!(start["nextOffset"], 2);
        let mut args = json!({"workspaceId":"a","path":"blob","transferId":id,"offset":2,"dataBase64":"Aw==","final":true});
        for (key, bad) in [
            ("workspaceId", json!("b")),
            ("path", json!("other")),
            ("offset", json!(0)),
            ("sha256", json!("bad")),
            ("dataBase64", json!("?")),
        ] {
            let mut invalid = args.clone();
            invalid[key] = bad;
            assert!(upload(invalid).is_err());
            assert!(!path.exists());
        }
        assert!(call(&ex, "download_file", args.clone()).is_err());
        fs::write(&path, "keep").unwrap();
        assert!(upload(args.clone()).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"keep");
        fs::remove_file(&path).unwrap();
        args["sha256"] = json!(crate::digest([0, 255, 3]));
        assert_eq!(upload(args.clone()).unwrap()["sha256"], args["sha256"]);
        assert_eq!(fs::read(&path).unwrap(), [0, 255, 3]);
        assert!(upload(args).is_err());
        assert!(upload(json!({"workspaceId":"a","path":"blob","dataBase64":""})).is_err());
    }

    #[tokio::test]
    async fn abort_expiry_and_close_drop_partial_files() {
        let (dir, ex, _db) = fixture();
        let start = || {
            call(
                &ex,
                "upload_file",
                json!({"workspaceId":"a","path":"blob","dataBase64":"AA==","final":false}),
            )
            .unwrap()
        };
        let transfers = &ex.0.transfers;
        let id = start();
        let abort =
            json!({"workspaceId":"a","path":"blob","transferId":id["transferId"],"action":"abort"});
        assert_eq!(
            call(&ex, "upload_file", abort.clone()).unwrap()["status"],
            "aborted"
        );
        assert!(call(&ex, "upload_file", abort).is_err());
        start();
        for t in transfers.pending.lock().unwrap().values_mut() {
            t.touched -= IDLE;
        }
        transfers.expire();
        assert_eq!(transfers.slots.available_permits(), MAX_PENDING);
        start();
        call(&ex, "close_workspace", json!({"workspaceId":"a"})).unwrap();
        assert_eq!(transfers.slots.available_permits(), MAX_PENDING);
        assert!(!dir.path().join("blob").exists());
    }

    #[tokio::test]
    async fn reject_changed_sources_and_outside_paths() {
        let (dir, ex, _db) = fixture();
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), dir.path().join("link")).unwrap();
        for path in ["../escape", "link/test", "/tmp/test"] {
            for tool in TRANSFER_TOOLS {
                assert!(
                    call(
                        &ex,
                        tool,
                        json!({"workspaceId":"a","path":path,"dataBase64":"AA=="})
                    )
                    .is_err()
                );
            }
        }
        assert!(!outside.path().join("test").exists());
        let download = |args| call(&ex, "download_file", args);
        let path = dir.path().join("blob");
        fs::write(&path, [0, 1, 2, 3]).unwrap();
        let first = download(json!({"workspaceId":"a","path":"blob","limit":2})).unwrap();
        let mut args = json!({"workspaceId":"a","path":"blob","transferId":first["transferId"],"limit":2,"offset":0});
        assert_eq!(download(args.clone()).unwrap(), first);
        fs::write(&path, [5, 6, 7, 8, 9]).unwrap();
        args["offset"] = json!(2);
        assert!(download(args).is_err());
        let empty = json!({"workspaceId":"a","path":"empty","dataBase64":""});
        call(&ex, "upload_file", empty.clone()).unwrap();
        assert_eq!(download(empty).unwrap()["sha256"], crate::digest([]));
        assert!(call(&ex,"upload_file", json!({"workspaceId":"a","path":"big","dataBase64":BASE64_STANDARD.encode(vec![0;CHUNK_BYTES+1])})).is_err());
    }

    #[tokio::test]
    async fn abort_uses_logical_path_even_after_retargeting() {
        let (dir, ex, _db) = fixture();
        let link = dir.path().join("link");
        symlink("one", &link).unwrap();
        let first = call(
            &ex,
            "upload_file",
            json!({"workspaceId":"a","path":"link","dataBase64":"AA==","final":false}),
        )
        .unwrap();
        fs::remove_file(&link).unwrap();
        symlink("two", &link).unwrap();
        let args = json!({"workspaceId":"a","path":"link","transferId":first["transferId"],"action":"abort"});
        assert_eq!(call(&ex, "upload_file", args).unwrap()["status"], "aborted");
    }

    #[tokio::test]
    async fn final_chunk_replays_after_transport_loss() {
        let (dir, ex, _db) = fixture();
        fs::write(dir.path().join("blob"), b"abc").unwrap();
        let first = call(
            &ex,
            "download_file",
            json!({"workspaceId":"a","path":"blob","limit":2}),
        )
        .unwrap();
        let args =
            json!({"workspaceId":"a","path":"blob","transferId":first["transferId"],"offset":2});
        let last = call(&ex, "download_file", args.clone()).unwrap();
        assert_eq!(call(&ex, "download_file", args).unwrap(), last);
    }

    #[tokio::test]
    async fn publish_staged_inode_without_copying() {
        let (dir, ex, _db) = fixture();
        let start = call(
            &ex,
            "upload_file",
            json!({"workspaceId":"a","path":"blob","dataBase64":"AA==","final":false}),
        )
        .unwrap();
        let staged =
            ex.0.transfers
                .pending
                .lock()
                .unwrap()
                .values()
                .next()
                .unwrap()
                .state
                .as_ref()
                .unwrap()
                .file
                .metadata()
                .unwrap();
        call(&ex,"upload_file",json!({"workspaceId":"a","path":"blob","dataBase64":"AQ==","transferId":start["transferId"],"offset":1,"final":true})).unwrap();
        assert_eq!(
            fs::metadata(dir.path().join("blob")).unwrap().ino(),
            staged.ino()
        );
    }

    #[tokio::test]
    async fn abort_wins_before_publication() {
        let (dir, ex, _db) = fixture();
        let start = call(
            &ex,
            "upload_file",
            json!({"workspaceId":"a","path":"blob","dataBase64":"AA==","final":false}),
        )
        .unwrap();
        let id = start["transferId"].as_str().unwrap();
        let hold = ex.0.edits.lock().unwrap();
        let worker = ex.clone();
        let args = json!({"workspaceId":"a","path":"blob","dataBase64":"AQ==","transferId":id,"offset":1,"final":true});
        let finish = std::thread::spawn(move || call(&worker, "upload_file", args));
        let since = Instant::now();
        while ex.0.transfers.pending.lock().unwrap()[id].state.is_some() {
            assert!(since.elapsed() < Duration::from_secs(5));
            std::thread::yield_now();
        }
        let abort = json!({"workspaceId":"a","path":"blob","transferId":id,"action":"abort"});
        assert_eq!(
            call(&ex, "upload_file", abort).unwrap()["status"],
            "aborted"
        );
        drop(hold);
        assert!(finish.join().unwrap().is_err());
        assert!(!dir.path().join("blob").exists());
    }
}
