use super::*;
use touch_tests::{WATCHDOG, fixture};

fn idle(executor: &Executor) -> usize {
    executor.0.idle_dbs.lock().unwrap().len()
}

fn read(executor: &Executor, workspace: &str) -> Result<Value> {
    let args = json!({"workspaceId":workspace,"path":"file"});
    executor
        .0
        .dispatch("read_file", &args, &CancellationToken::new())
}

#[tokio::test]
async fn only_clean_calls_return_their_connection() {
    let (dir, executor, _db) = fixture();
    fs::write(dir.path().join("file"), "ok").unwrap();
    let core = &executor.0;
    let clean = || {
        assert_ne!(read(&executor, "a").unwrap()["isError"], true);
        assert_eq!(idle(&executor), 1);
    };
    clean();
    clean();

    assert!(read(&executor, "unknown").is_err());
    assert_eq!(idle(&executor), 0);

    clean();
    let args = json!({"workspaceId":"a","path":"missing"});
    let reply = core.dispatch("read_file", &args, &CancellationToken::new());
    assert!(reply.is_err() || reply.unwrap()["isError"] == true);
    assert_eq!(idle(&executor), 0);

    clean();
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let args = json!({"workspaceId":"a","path":"file"});
    assert!(core.dispatch("read_file", &args, &cancelled).is_err());
    assert_eq!(idle(&executor), 0);

    clean();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _terminal = core.terminal.lock().unwrap();
        panic!("injected terminal failure");
    }));
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let args = json!({"workspaceId":"a"});
        core.dispatch("terminal_list", &args, &CancellationToken::new())
    }));
    assert!(panicked.is_err());
    assert_eq!(idle(&executor), 0);
    clean();
}

#[tokio::test]
async fn idle_connections_are_bounded_and_do_not_stall_checkpoints() {
    let (_dir, executor, _db) = fixture();
    let core = &executor.0;
    for _ in 0..MAX_IDLE_DATABASES + 2 {
        let db = core.config.database().unwrap();
        core.session(&db, "a").unwrap();
        core.keep(db);
    }
    assert_eq!(idle(&executor), MAX_IDLE_DATABASES);

    // An open read transaction would pin every later WAL frame.
    let db = core.idle_dbs.lock().unwrap().pop().unwrap();
    db.execute_batch("BEGIN").unwrap();
    core.session(&db, "a").unwrap();
    core.keep(db);
    assert_eq!(idle(&executor), MAX_IDLE_DATABASES - 1);

    core.touch_db
        .lock()
        .unwrap()
        .pragma_update(None, "wal_autocheckpoint", 10)
        .unwrap();
    for _ in 0..200 {
        core.touch_workspace("a").unwrap();
    }
    let wal = core.config.state.join("devspace.sqlite-wal");
    let frames = fs::metadata(wal).unwrap().len() / 4096;
    assert!(frames < 100, "WAL grew to {frames} frames");
}

#[tokio::test(flavor = "multi_thread")]
async fn long_calls_do_not_block_reads() {
    let (dir, executor, _db) = fixture();
    fs::write(dir.path().join("file"), "ok").unwrap();
    let shells: Vec<_> = (0..4)
        .map(|i| {
            let executor = executor.clone();
            tokio::spawn(async move {
                let command = format!("touch started{i}; until [ -e go ]; do sleep 0.01; done");
                let args = json!({"workspaceId":"a","command":command,"timeout":120});
                let cancel = CancellationToken::new();
                executor.execute("run_shell", args, "shell", cancel).await
            })
        })
        .collect();
    let reads = async {
        while !(0..4).all(|i| dir.path().join(format!("started{i}")).exists()) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        for _ in 0..8 {
            let args = json!({"workspaceId":"a","path":"file"});
            let cancel = CancellationToken::new();
            let reply = executor.execute("read_file", args, "read", cancel).await;
            assert_ne!(reply.unwrap()["isError"], true);
        }
    };
    let finished = tokio::time::timeout(WATCHDOG, reads).await;
    let blocked = shells.iter().all(|shell| !shell.is_finished());
    // Release the commands before any assertion, or a failure would hang.
    fs::write(dir.path().join("go"), "").unwrap();
    for shell in shells {
        assert_ne!(shell.await.unwrap().unwrap()["isError"], true);
    }
    assert!(blocked, "a command ended early");
    finished.expect("reads waited for running commands");
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_closes_every_connection() {
    let (dir, executor, db) = fixture();
    drop(db);
    let shell = |command: &str| {
        let executor = executor.clone();
        let args = json!({"workspaceId":"a","command":command,"timeout":120});
        tokio::spawn(async move {
            let cancel = CancellationToken::new();
            executor.execute("run_shell", args, "shell", cancel).await
        })
    };
    shell("true").await.unwrap().unwrap();
    assert_eq!(idle(&executor), 1);

    // The running command takes the idle connection, then the stop cancels it.
    let running = shell("touch started; sleep 60");
    let start = Instant::now();
    while !dir.path().join("started").exists() {
        assert!(start.elapsed() < WATCHDOG, "the command never started");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    executor.stop(WATCHDOG).await;
    assert_eq!(running.await.unwrap().unwrap()["isError"], true);
    assert_eq!(idle(&executor), 0);

    // Closing the last connection removes the WAL.
    let parked = executor.0.config.database().unwrap();
    executor.0.keep(parked);
    let wal = executor.0.config.state.join("devspace.sqlite-wal");
    assert!(wal.exists());
    drop(executor);
    let start = Instant::now();
    while wal.exists() {
        assert!(start.elapsed() < WATCHDOG, "a connection stayed open");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}
