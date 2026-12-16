use super::*;
use std::thread;

fn fixture() -> (tempfile::TempDir, Executor, Connection) {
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
             VALUES(?1,?2,'2000-01-01T00:00:00Z','2000-01-01T00:00:00Z')",
            (id, root.to_str().unwrap()),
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

// Hold the writer until each caller has joined. No sleeps or latency thresholds.
fn queue(
    executor: &Executor,
    id: &'static str,
    token: CancellationToken,
    followers: usize,
) -> thread::JoinHandle<Result<Value>> {
    let core = executor.0.clone();
    let job = thread::spawn(move || {
        core.dispatch(
            "write_file",
            &json!({"workspaceId":id,"path":id,"content":"ok"}),
            &token,
        )
    });
    let pending = &executor.0.pending_touches;
    while pending.lock().unwrap().as_ref().map(Vec::len) != Some(followers) {
        assert!(!job.is_finished(), "tool returned before commit");
        thread::yield_now();
    }
    job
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
    let jobs = [
        queue(&executor, "a", CancellationToken::new(), 0),
        queue(&executor, "b", CancellationToken::new(), 1),
        queue(&executor, "c", CancellationToken::new(), 2),
    ];
    drop(writer);
    for job in jobs {
        let error = job.join().unwrap().unwrap_err();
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
    let a = queue(&executor, "a", CancellationToken::new(), 0);
    let b = queue(&executor, "b", cancel.clone(), 1);
    let c = queue(&executor, "c", CancellationToken::new(), 2);
    cancel.cancel();
    core.maintain_workspaces(&db, Utc::now()).unwrap();
    assert!(core.session(&db, "idle").is_err());
    assert_eq!(updates(&db), "");
    assert!(!a.is_finished() && !b.is_finished() && !c.is_finished());
    drop(writer);
    assert_ne!(a.join().unwrap().unwrap()["isError"], true);
    let error = b.join().unwrap().unwrap_err();
    assert!(error.to_string().contains("cancelled"));
    assert_ne!(c.join().unwrap().unwrap()["isError"], true);
    assert!(!dir.path().join("b").exists());
    assert_eq!(updates(&db), "abc");
}
