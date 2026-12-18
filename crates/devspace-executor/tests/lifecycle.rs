use chrono::{TimeDelta, Utc};
use devspace_executor::{Config, Executor, autoload_skills};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{fs, path::Path, process::Command, time::Duration};
use tempfile::{TempDir, tempdir};
use tokio_util::sync::CancellationToken;

fn fixture() -> (TempDir, Config) {
    let dir = tempdir().unwrap();
    let base = dir.path();
    let root = base.join("project");
    fs::create_dir(&root).unwrap();
    let mut c = Config::from_machine(
        &json!({
            "stateDir":base.join("state"),"worktreeRoot":base.join("trees"),
            "allowedRoots":[root],
            "terminals":{"runtimeDir":base.join("tmux"),"useUserSystemd":false}
        }),
        &[],
    )
    .unwrap();
    c.skills_enabled = false;
    c.agent_dir = base.join("agent");
    c.global_instructions_file = base.join("global.md");
    c.skill_paths.clear();
    (dir, c)
}
async fn call(e: &Executor, tool: &str, args: Value) -> Value {
    let result = e
        .execute(tool, args, "test", CancellationToken::new())
        .await
        .unwrap();
    assert_ne!(result["isError"], true, "{result}");
    result["structuredContent"].clone()
}
fn git(root: &Path, args: &[&str]) {
    let output = Command::new("git")
        .current_dir(root)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn autoload_only_enabled_global_documents_in_config_order() {
    let (dir, mut c) = fixture();
    c.skills_enabled = true;
    c.auto_load_skills = ["second", "disabled", "missing", "large", "first", "local"]
        .map(String::from)
        .to_vec();
    for name in &c.auto_load_skills {
        if name == "missing" {
            continue;
        }
        let base = if name == "local" {
            dir.path().join("project/.pi")
        } else {
            c.agent_dir.clone()
        };
        let skill = base.join("skills").join(name);
        fs::create_dir_all(&skill).unwrap();
        let body = if name == "large" {
            "x".repeat(65536)
        } else {
            "body".into()
        };
        fs::write(
            skill.join("SKILL.md"),
            format!(
                "---\nname: {name}\ndescription: test\ndisable-model-invocation: {}\n---\n{body}",
                name == "disabled"
            ),
        )
        .unwrap();
    }
    let docs = autoload_skills(&c);
    assert_eq!(
        docs.iter().map(|d| d.0.as_str()).collect::<Vec<_>>(),
        ["second", "first"]
    );
    assert!(docs[0].1.ends_with("second/SKILL.md") && docs[0].2.ends_with("body"));
}

#[tokio::test]
async fn maintenance_only_removes_clean_unchanged_worktrees() {
    let (dir, c) = fixture();
    let root = dir.path().join("project");
    git(&root, &["init", "-q"]);
    fs::write(root.join(".gitignore"), "ignored\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "initial"]);
    let e = Executor::new(c).unwrap();
    let mut trees = Vec::new();
    for _ in 0..4 {
        let w = call(&e, "open_workspace", json!({"path":root,"mode":"isolated"})).await;
        trees.push(std::path::PathBuf::from(w["root"].as_str().unwrap()));
    }
    git(&trees[1], &["commit", "-qm", "keep", "--allow-empty"]);
    fs::write(trees[2].join("ignored"), "keep").unwrap();
    fs::rename(&trees[3], dir.path().join("original")).unwrap();
    fs::create_dir(&trees[3]).unwrap();
    fs::write(trees[3].join("replacement"), "keep").unwrap();
    e.maintenance(Utc::now() + TimeDelta::days(60))
        .await
        .unwrap();
    assert!(!trees[0].exists());
    git(&trees[1], &["rev-parse", "--verify", "HEAD^"]);
    assert!(trees[2].join("ignored").exists());
    assert!(trees[3].join("replacement").exists());
    assert!(root.join(".gitignore").exists());
}

#[tokio::test]
async fn migrate_and_protect_busy_checkout_until_cancelled() {
    let (dir, c) = fixture();
    let root = dir.path().join("project");
    let state = dir.path().join("state");
    fs::create_dir(&state).unwrap();
    let db = Connection::open(state.join("devspace.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE workspace_sessions (id TEXT PRIMARY KEY,root TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,last_used_at TEXT NOT NULL)").unwrap();
    db.execute(
        "INSERT INTO workspace_sessions VALUES('existing',?1,'active',?2,?2)",
        (root.to_str().unwrap(), Utc::now().to_rfc3339()),
    )
    .unwrap();
    let e = Executor::new(c).unwrap();
    let cancel = CancellationToken::new();
    let job = tokio::spawn({
        let signal = cancel.clone();
        let worker = e.clone();
        async move {
            worker
                .execute(
                    "run_shell",
                    json!({"workspaceId":"existing","command":"touch running && sleep 20"}),
                    "job",
                    signal,
                )
                .await
                .unwrap()
        }
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !root.join("running").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let future = Utc::now() + TimeDelta::days(60);
    let count = || {
        db.query_row("SELECT count(*) FROM workspace_sessions", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap()
    };
    e.maintenance(future).await.unwrap();
    assert_eq!(count(), 1);
    cancel.cancel();
    assert_eq!(job.await.unwrap()["isError"], true);
    e.maintenance(future).await.unwrap();
    assert_eq!(count(), 0);
    assert!(root.join("running").exists());
}
#[tokio::test]
async fn closing_a_missing_root_leaves_the_original_and_replacement_alone() {
    let (dir, c) = fixture();
    let root = dir.path().join("project");
    let e = Executor::new(c).unwrap();
    let w = call(&e, "open_workspace", json!({"path":root})).await;
    fs::rename(&root, dir.path().join("moved")).unwrap();
    let closed = call(
        &e,
        "close_workspace",
        json!({"workspaceId":w["workspaceId"]}),
    )
    .await;
    assert_eq!(closed["workspace"]["closed"], true);
    assert!(dir.path().join("moved").exists());
    assert!(!root.exists());
}

#[tokio::test]
async fn open_does_not_block_an_unrelated_read() {
    use std::os::unix::fs::PermissionsExt;
    let (dir, _) = fixture();
    let root = dir.path().join("project");
    fs::create_dir(root.join("slow")).unwrap();
    let wrapper = dir.path().join("shell");
    fs::write(
        &wrapper,
        r#"#!/bin/bash
if [[ $PWD == */slow ]]; then
    touch entered
    for i in {1..100}; do test -e done && break; sleep 0.03; done
fi
exec /bin/bash "$@"
"#,
    )
    .unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).unwrap();
    let mut c=Config::from_machine(&json!({"stateDir":dir.path().join("state"),"worktreeRoot":dir.path().join("trees"),"allowedRoots":[root],"shell":{"path":wrapper}}),&[]).unwrap();
    c.skills_enabled = false;
    c.global_instructions_file = dir.path().join("global.md");
    let e = Executor::new(c).unwrap();
    let w = call(&e, "open_workspace", json!({"path":root})).await;
    let slow = root.join("slow");
    let job = tokio::spawn({
        let e = e.clone();
        let args = json!({"path":slow});
        async move { call(&e, "open_workspace", args).await }
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !slow.join("entered").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let read = tokio::time::timeout(
        Duration::from_secs(1),
        call(
            &e,
            "read_file",
            json!({"workspaceId":w["workspaceId"],"path":"slow/entered"}),
        ),
    )
    .await;
    fs::write(slow.join("done"), "").unwrap();
    job.await.unwrap();
    read.expect("an unrelated read was blocked by the open");
}

#[tokio::test]
async fn new_files_follow_umask_and_edits_follow_first_line_ending() {
    use std::os::unix::fs::PermissionsExt;
    let (dir, c) = fixture();
    let root = dir.path().join("project");
    let e = Executor::new(c).unwrap();
    let w = call(&e, "open_workspace", json!({"path":root})).await;
    fs::write(root.join("reference"), "").unwrap();
    let file = root.join("created");
    call(
        &e,
        "write_file",
        json!({"workspaceId":w["workspaceId"],"path":"created","content":"one\ntwo\r\nthree\n"}),
    )
    .await;
    let mode = |p: &Path| p.metadata().unwrap().permissions().mode();
    let actual = mode(&file);
    call(&e,"edit_file",json!({"workspaceId":w["workspaceId"],"path":"created","edits":[{"oldText":"three","newText":"four"}]})).await;
    assert_eq!(
        (actual, fs::read_to_string(file).unwrap()),
        (mode(&root.join("reference")), "one\ntwo\nfour\n".into())
    );
}

#[tokio::test]
async fn large_image_fits_a_node_response() {
    let (dir, c) = fixture();
    let root = dir.path().join("project");
    let e = Executor::new(c).unwrap();
    let w = call(&e, "open_workspace", json!({"path":root})).await;
    let path = root.join("large.bmp");
    image::RgbImage::new(2200, 200).save(&path).unwrap();
    assert!(path.metadata().unwrap().len() > 1024 * 1024);
    let response = e
        .execute(
            "read_file",
            json!({"workspaceId":w["workspaceId"],"path":"large.bmp"}),
            "image",
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(response["content"][1]["type"], "image");
    assert!(response.to_string().len() < 1024 * 1024 - 256);
}

#[tokio::test]
async fn disabled_skill_is_readable_only_by_explicit_path() {
    let (dir, mut c) = fixture();
    c.skills_enabled = true;
    let base = c.agent_dir.join("skills/private");
    fs::create_dir_all(&base).unwrap();
    let doc = base.join("SKILL.md");
    fs::write(
        &doc,
        "---\nname: private\ndescription: hidden\ndisable-model-invocation: true\n---\nExplicit",
    )
    .unwrap();
    let e = Executor::new(c).unwrap();
    let w = call(
        &e,
        "open_workspace",
        json!({"path":dir.path().join("project")}),
    )
    .await;
    assert_eq!(w["skills"], json!([]));
    call(
        &e,
        "read_file",
        json!({"workspaceId":w["workspaceId"],"path":doc}),
    )
    .await;
}

#[tokio::test]
async fn doctor_uses_the_executor_shell() {
    let (_dir, c) = fixture();
    let report = tokio::task::spawn_blocking(move || c.shell_diagnostics())
        .await
        .unwrap()
        .unwrap();
    for prefix in [
        "Executor PATH: ",
        "tmux=",
        "opencode=",
        "cargo=",
        "uv=",
        "bun=",
        "npm=",
        "mise=",
        "user_systemd=",
        "privilege_escalation=",
    ] {
        assert!(report.lines().any(|line| line.starts_with(prefix)));
    }
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn linux_executor_protects_process_environment() {
    let (_dir, config) = fixture();
    let _executor = Executor::new(config).unwrap();
    // Query policy only. The test never opens a process environment.
    let dumpable = unsafe { libc::prctl(libc::PR_GET_DUMPABLE, 0usize, 0usize, 0usize, 0usize) };
    assert_eq!(dumpable, 0);
    devspace_executor::protect_process().unwrap();
}

#[tokio::test]
async fn stopping_ends_every_command_first() {
    let (dir, config) = fixture();
    let root = dir.path().join("project");
    let executor = Executor::new(config).unwrap();
    let opened = call(&executor, "open_workspace", json!({"path": root})).await;
    let id = opened["workspaceId"].clone();

    let start = |name: &str| {
        let executor = executor.clone();
        let args = json!({
            "workspaceId": id,
            "command": format!("echo $$ > {name}.tmp; mv {name}.tmp {name}; sleep 60"),
            "timeout": 90,
        });
        tokio::spawn(async move {
            executor
                .execute("run_shell", args, "test", CancellationToken::new())
                .await
        })
    };
    let waiting = start("waiting");
    let abandoned = start("abandoned");
    let mut commands = Vec::new();
    for name in ["waiting", "abandoned"] {
        while !root.join(name).exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let pid = fs::read_to_string(root.join(name)).unwrap();
        commands.push(pid.trim().parse::<i32>().unwrap());
    }

    // Nobody waits for this call any more, but its thread still runs.
    abandoned.abort();
    executor.stop(Duration::from_secs(10)).await;

    for pid in commands {
        // SAFETY: signal 0 only asks whether the process exists.
        let gone = unsafe { libc::kill(pid, 0) } == -1;
        assert!(gone, "{pid} has ended and was reaped");
    }
    let result = waiting.await.unwrap().unwrap();
    assert!(result.to_string().contains("Command aborted"), "{result}");
    let refused = executor
        .execute(
            "read_file",
            json!({"workspaceId": id, "path": "waiting"}),
            "test",
            CancellationToken::new(),
        )
        .await;
    assert_eq!(refused.unwrap_err().to_string(), "DevSpace is stopping");
}

#[tokio::test]
async fn executor_skips_missing_root_and_keeps_it_unavailable() {
    let dir = tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let present = base.join("present");
    let missing = base.join("missing");
    fs::create_dir(&present).unwrap();

    let mut c = Config::from_machine(
        &json!({
            "stateDir": base.join("state"),
            "worktreeRoot": base.join("trees"),
            "allowedRoots": [missing, present],
            "terminals": {"runtimeDir": base.join("tmux"), "useUserSystemd": false}
        }),
        &[],
    )
    .unwrap();
    c.skills_enabled = false;
    c.skill_paths.clear();

    let executor = Executor::new(c).unwrap();
    let opened = call(&executor, "open_workspace", json!({"path": present})).await;
    assert!(opened["workspaceId"].as_str().is_some());

    fs::create_dir(&missing).unwrap();
    let err = executor
        .execute(
            "open_workspace",
            json!({"path": missing}),
            "test",
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("outside configured logical roots"),
        "{err:#}"
    );
}
