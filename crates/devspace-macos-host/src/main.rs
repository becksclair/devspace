//! The permanent parent of the macOS gateway.
//!
//! macOS checks file access and Accessibility against the process launchd
//! started, not the child doing the work. This one holds those grants, so
//! gateway releases can change without asking for them again. It only runs the
//! launcher fixed at build time, passes on signals and exits when that does.
use std::{
    env, io, mem,
    os::unix::process::{CommandExt, ExitStatusExt},
    process::{Command, ExitCode},
    ptr,
};

const LAUNCHER: Option<&str> = option_env!("DEVSPACE_HOST_LAUNCHER");

/// How long the child may take to stop before it is killed. A busy gateway
/// waits five seconds for running calls and only then kills their commands.
/// The plist must set `ExitTimeOut` above this: if launchd kills this process
/// first, the child outlives it and runs beside its replacement.
const STOP_SECONDS: libc::c_uint = 8;

fn main() -> ExitCode {
    let Some(launcher) = LAUNCHER else {
        eprintln!("devspace-macos-host was built without DEVSPACE_HOST_LAUNCHER");
        return ExitCode::from(78);
    };
    if env::args_os().len() != 1 {
        eprintln!("devspace-macos-host takes no arguments");
        return ExitCode::from(64);
    }
    supervise(launcher).unwrap_or_else(|error| {
        eprintln!("devspace-macos-host: {error}");
        ExitCode::from(71)
    })
}

extern "C" fn noop(_: libc::c_int) {}

fn supervise(launcher: &str) -> io::Result<ExitCode> {
    // Block these before the child exists, so a signal can never end this
    // process and leave the child behind. macOS drops a blocked SIGCHLD unless
    // it has a handler.
    // SAFETY: the set is initialized before use and the handler does nothing.
    let signals = unsafe {
        let mut set = mem::zeroed();
        libc::sigemptyset(&mut set);
        for signal in [
            libc::SIGTERM,
            libc::SIGINT,
            libc::SIGHUP,
            libc::SIGALRM,
            libc::SIGCHLD,
        ] {
            libc::sigaddset(&mut set, signal);
        }
        libc::signal(libc::SIGCHLD, noop as *const () as libc::sighandler_t);
        if libc::sigprocmask(libc::SIG_BLOCK, &set, ptr::null_mut()) != 0 {
            return Err(io::Error::last_os_error());
        }
        set
    };

    // Stay in one process group. If this process is killed outright, launchd
    // still asks the rest of the group to stop.
    let mut command = Command::new(launcher);
    // The child would inherit the blocked signals and could never be stopped.
    // SAFETY: sigprocmask may be called between fork and exec.
    unsafe {
        command.pre_exec(move || {
            match libc::sigprocmask(libc::SIG_UNBLOCK, &signals, ptr::null_mut()) {
                0 => Ok(()),
                _ => Err(io::Error::last_os_error()),
            }
        });
    }
    let mut child = command.spawn()?;
    let mut stopping = false;
    loop {
        let mut signal = 0;
        // SAFETY: both pointers are valid, and the child is not reaped until
        // `try_wait` returns its status, so its ID cannot be reused here.
        unsafe {
            libc::sigwait(&signals, &mut signal);
            if signal != libc::SIGCHLD {
                // A repeated stop signal must not move the deadline.
                if !mem::replace(&mut stopping, true) {
                    libc::alarm(STOP_SECONDS);
                }
                let signal = if signal == libc::SIGALRM {
                    libc::SIGKILL
                } else {
                    signal
                };
                libc::kill(child.id() as libc::pid_t, signal);
                continue;
            }
        }
        if let Some(status) = child.try_wait()? {
            let code = status
                .code()
                .unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
            return Ok(ExitCode::from(code as u8));
        }
    }
}
