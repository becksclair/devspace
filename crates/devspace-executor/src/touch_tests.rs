use super::*;
use std::{sync::mpsc, thread};

pub(super) fn fixture() -> (tempfile::TempDir, Executor, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let cfg = Config::from_machine(&json!({
        "stateDir":root.join("state"),"worktreeRoot":root.join("trees"),
        "allowedRoots":[root],"terminals":{"runtimeDir":root.join("tmux"),"useUserSystemd":false}
    }), &[]).unwrap();
    let executor = Executor::new(cfg).unwrap();
    let db = executor.0.config.database().unwrap();
    for id in ["a", "b", "c", "idle"] {
        db.execute(
            "INSERT INTO workspace_sessions (id,root,created_at,last_used_at)
             VALUES(?1,?2,?3,?3)",
            (id, root.to_str().unwrap(), now()),
        )
        .unwrap();
    }
    db.execute_batch(
        "CREATE TABLE history(id TEXT);
         CREATE TRIGGER record AFTER UPDATE OF last_used_at ON workspace_sessions
         BEGIN INSERT INTO history VALUES(NEW.id); END;",
    )
    .unwrap();
    (dir, executor, db)
}

fn updates(db: &Connection) -> String {
    db.query_row(
        "SELECT coalesce(group_concat(id,'' ORDER BY rowid),'') FROM history",
        [],
        |row| row.get(0),
    )
    .unwrap()
}

// The writer stays locked until all three callers have joined. Only use
// timeouts as a watchdog for lost notifications, never to form the batch.
pub(super) const WATCHDOG: Duration = Duration::from_secs(30);

fn queue(executor: &Executor, middle: CancellationToken) -> [mpsc::Receiver<Result<Value>>; 3] {
    let start = Instant::now();
    std::array::from_fn(|i| {
        let id = ["a", "b", "c"][i];
        let token = if i == 1 {
            middle.clone()
        } else {
            CancellationToken::new()
        };
        let core = executor.0.clone();
        let (done, reply) = mpsc::channel();
        thread::spawn(move || {
            let args = json!({"workspaceId":id,"path":id,"content":"ok"});
            let _ = done.send(core.dispatch("write_file", &args, &token));
        });
        let pending = &executor.0.pending_touches;
        while !pending
            .try_lock()
            .is_ok_and(|p| p.as_ref().map(Vec::len) == Some(i))
        {
            assert!(start.elapsed() < WATCHDOG, "caller {id} never joined");
            assert!(matches!(reply.try_recv(), Err(mpsc::TryRecvError::Empty)));
            thread::yield_now();
        }
        reply
    })
}

#[tokio::test]
async fn failed_commit_reaches_every_caller_and_releases_writer() {
    let (dir, executor, db) = fixture();
    // Deferred foreign keys let all UPDATEs succeed and fail only at COMMIT.
    db.execute_batch(
        "CREATE TABLE checked(ws TEXT REFERENCES workspace_sessions(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TRIGGER reject_b AFTER UPDATE OF last_used_at ON workspace_sessions
         WHEN NEW.id='b' BEGIN INSERT INTO checked VALUES('absent'); END;"
    ).unwrap();
    let writer = executor.0.touch_db.lock().unwrap();
    let jobs = queue(&executor, CancellationToken::new());
    drop(writer);
    for job in jobs {
        let error = job.recv_timeout(WATCHDOG).unwrap().unwrap_err();
        assert!(error.to_string().contains("FOREIGN KEY"));
    }
    for id in ["a", "b", "c"] {
        assert!(!dir.path().join(id).exists());
    }
    assert_eq!(updates(&db), "");
    executor.0.touch_workspace("a").unwrap();
    assert_eq!(updates(&db), "a");
}

#[tokio::test]
async fn queued_calls_keep_leases_and_observe_cancellation() {
    let (dir, executor, db) = fixture();
    let core = &executor.0;
    let writer = core.touch_db.lock().unwrap();
    let cancel = CancellationToken::new();
    let jobs = queue(&executor, cancel.clone());
    cancel.cancel();
    let expired = Utc::now() + chrono::TimeDelta::days(60);
    core.maintain_workspaces(&db, expired).unwrap();
    assert!(core.session(&db, "idle").is_err());
    assert_eq!(updates(&db), "");
    for job in &jobs {
        assert!(matches!(job.try_recv(), Err(mpsc::TryRecvError::Empty)));
    }
    drop(writer);
    let [a, b, c] = jobs.map(|job| job.recv_timeout(WATCHDOG).unwrap());
    assert_ne!(a.unwrap()["isError"], true);
    assert!(b.unwrap_err().to_string().contains("cancelled"));
    assert_ne!(c.unwrap()["isError"], true);
    assert!(!dir.path().join("b").exists());
    assert_eq!(updates(&db), "abc");
}

#[tokio::test]
async fn poisoned_writer_does_not_strand_the_next_group() {
    let (_dir, executor, _db) = fixture();
    let writer = executor.0.touch_db.lock().unwrap();
    let jobs = queue(&executor, CancellationToken::new());
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let _writer = writer;
        panic!("injected writer failure");
    }));
    assert!(executor.0.touch_db.is_poisoned());
    for job in jobs {
        let error = job.recv_timeout(WATCHDOG).unwrap().unwrap_err();
        assert!(error.to_string().contains("writer unavailable"));
    }
    assert!(executor.0.pending_touches.lock().unwrap().is_none());
    assert!(executor.0.touch_workspace("a").is_err());
}
