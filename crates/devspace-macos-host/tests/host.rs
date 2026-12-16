#![cfg(unix)]
//! Builds the host around a fixture launcher, as installation does.
use std::{
    fs,
    io::{BufRead, BufReader},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::OnceLock,
    thread::sleep,
    time::{Duration, Instant},
};

const LAUNCHER: &str = r#"#!/bin/sh
case "$MODE" in
  code) exit 7 ;;
  signal) kill -KILL $$ ;;
  stuck) trap '' TERM; echo $$; while :; do sleep 0.05; done ;;
esac
trap 'exit 8' TERM
trap 'exit 9' INT
echo $$
while :; do sleep 0.05; done
"#;

fn host() -> &'static Path {
    static HOST: OnceLock<PathBuf> = OnceLock::new();
    HOST.get_or_init(|| {
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR"));
        let launcher = dir.join("launcher");
        fs::write(&launcher, LAUNCHER).unwrap();
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700)).unwrap();
        let built = Command::new(env!("CARGO"))
            .args(["build", "--quiet", "--locked", "--offline", "--target-dir"])
            .arg(dir.join("host"))
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .env("DEVSPACE_HOST_LAUNCHER", &launcher)
            .env_remove("CARGO_BUILD_TARGET")
            .status()
            .unwrap();
        assert!(built.success());
        dir.join("host/debug/devspace-macos-host")
    })
}

fn launcher_pid(child: &mut Child) -> i32 {
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    line.trim().parse().unwrap()
}

fn exit_code(mut child: Child) -> Option<i32> {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait().unwrap() {
            return status.code();
        }
        sleep(Duration::from_millis(20));
    }
    child.kill().unwrap();
    panic!("the host did not exit");
}

#[test]
fn passes_on_stop_signals_and_leaves_no_child() {
    for (signal, code) in [(libc::SIGTERM, 8), (libc::SIGINT, 9)] {
        let mut child = Command::new(host()).stdout(Stdio::piped()).spawn().unwrap();
        let launcher = launcher_pid(&mut child);
        assert_ne!(launcher, child.id() as i32);

        // SAFETY: both processes belong to this test and are still unreaped.
        unsafe { libc::kill(child.id() as i32, signal) };
        assert_eq!(exit_code(child), Some(code));
        assert_eq!(unsafe { libc::kill(launcher, 0) }, -1);
    }
}

#[test]
fn kills_a_launcher_that_will_not_stop() {
    let mut child = Command::new(host())
        .env("MODE", "stuck")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let launcher = launcher_pid(&mut child);

    let asked = Instant::now();
    // SAFETY: both processes belong to this test and are still unreaped.
    unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
    sleep(Duration::from_secs(2));
    unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
    assert_eq!(exit_code(child), Some(137));
    // The second signal must not have moved the deadline to ten seconds.
    assert!((7.5..9.5).contains(&asked.elapsed().as_secs_f64()));
    assert_eq!(unsafe { libc::kill(launcher, 0) }, -1);
}

#[test]
fn exits_as_the_launcher_did() {
    for (mode, code) in [("code", 7), ("signal", 137)] {
        let child = Command::new(host()).env("MODE", mode).spawn().unwrap();
        assert_eq!(exit_code(child), Some(code));
    }
}

#[test]
fn refuses_arguments() {
    let child = Command::new(host()).arg("/bin/sh").spawn().unwrap();
    assert_eq!(exit_code(child), Some(64));
}
