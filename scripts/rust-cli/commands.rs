//! Run the same command tests against Cargo's binary in local and CI workspace tests.
use std::process::Command;

#[test]
fn operator_commands() {
    let status = Command::new("python3")
        .arg("../../scripts/rust-cli/test.py")
        .arg(env!("CARGO_BIN_EXE_devspace"))
        .status()
        .expect("Python 3 is required for the CLI tests");
    assert!(status.success(), "CLI tests exited with {status}");
}
