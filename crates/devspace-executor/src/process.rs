use crate::{Config, field, text};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env,
    io::{Read, Seek, SeekFrom},
    path::Path,
    process::{Output, Stdio},
    time::Duration,
};
use tokio::{process::Command, runtime::Handle};
use tokio_util::sync::CancellationToken;

const GUI: [&str; 9] = [
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_CURRENT_DESKTOP",
    "XDG_SESSION_DESKTOP",
    "XDG_SESSION_TYPE",
    "DESKTOP_SESSION",
    "KDE_FULL_SESSION",
    "KDE_SESSION_VERSION",
];

pub(crate) fn output(command: &mut Command, seconds: u64) -> Result<Output> {
    command.kill_on_drop(true).stdin(Stdio::null());
    Ok(Handle::current().block_on(async {
        tokio::time::timeout(Duration::from_secs(seconds), command.output()).await
    })??)
}

impl Config {
    fn filter(&self, cmd: &mut Command) {
        for key in &self.secrets {
            cmd.env_remove(key);
        }
    }
    pub(crate) fn git_env(
        &self,
        cwd: &Path,
        args: &[&str],
        env: &[(&str, &str)],
    ) -> Result<String> {
        let mut cmd = Command::new("git");
        cmd.current_dir(cwd)
            .args(args)
            .envs(env.iter().copied())
            .env("GIT_OPTIONAL_LOCKS", "0");
        self.filter(&mut cmd);
        let r = output(&mut cmd, 120)?;
        ensure!(
            r.status.success(),
            "git {} failed: {}",
            args[0],
            String::from_utf8_lossy(&r.stderr)
                .trim()
                .chars()
                .take(500)
                .collect::<String>()
        );
        ensure!(
            r.stdout.len() <= 50 * 1024 * 1024,
            "Git output exceeded 50 MB"
        );
        Ok(String::from_utf8_lossy(&r.stdout).into_owned())
    }
    pub(crate) fn git(&self, cwd: &Path, args: &[&str]) -> Result<String> {
        Ok(self.git_env(cwd, args, &[])?.trim().to_owned())
    }

    pub(crate) fn environment(&self) -> BTreeMap<String, String> {
        let mut vars: BTreeMap<_, _> = env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect();
        vars.extend(self.shell.environment.clone());
        for key in &self.secrets {
            vars.remove(key);
        }
        let home = vars.get("HOME").cloned().unwrap_or_default();
        let data = vars
            .get("XDG_DATA_HOME")
            .cloned()
            .unwrap_or_else(|| format!("{home}/.local/share"));
        let mut path = vec![format!("{home}/.local/bin"), format!("{home}/bin")];
        for (var, default, subdir) in [
            ("BUN_INSTALL", format!("{home}/.bun"), "bin"),
            ("CARGO_HOME", format!("{home}/.cargo"), "bin"),
            ("MISE_DATA_DIR", format!("{data}/mise"), "shims"),
        ] {
            path.push(format!("{}/{subdir}", vars.get(var).unwrap_or(&default)));
        }
        for var in ["PNPM_HOME", "PATH"] {
            if let Some(value) = vars.get(var) {
                for part in value.split(':').filter(|v| !v.is_empty()) {
                    if !path.iter().any(|p| p == part) {
                        path.push(part.into());
                    }
                }
            }
        }
        vars.insert("PATH".into(), path.join(":"));
        if cfg!(target_os = "linux")
            && (vars.contains_key("XDG_RUNTIME_DIR")
                || vars.contains_key("DBUS_SESSION_BUS_ADDRESS"))
            && let Ok(r) = output(
                Command::new("busctl").env_clear().envs(&vars).args([
                    "--user",
                    "--json=short",
                    "get-property",
                    "org.freedesktop.systemd1",
                    "/org/freedesktop/systemd1",
                    "org.freedesktop.systemd1.Manager",
                    "Environment",
                ]),
                1,
            )
            && let Ok(data) = serde_json::from_slice::<Value>(&r.stdout)
            && data["type"] == "as"
        {
            for entry in data["data"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if let Some((key, value)) = entry.split_once('=')
                    && GUI.contains(&key)
                    && !self.shell.environment.contains_key(key)
                    && !self.secrets.contains(key)
                    && !value.is_empty()
                    && !value.contains('\0')
                {
                    vars.insert(key.into(), value.into());
                }
            }
        }
        vars
    }

    pub(crate) fn prepared(&self, command: &str) -> String {
        let keys = self.secrets.iter().cloned().collect::<Vec<_>>().join(" ");
        format!("unset {keys} || exit 126; {command}")
    }
    fn shell_command(&self, cwd: &Path, command: &str) -> Command {
        let mut cmd = Command::new(&self.shell.path);
        cmd.env_clear()
            .envs(self.environment())
            .env("PWD", cwd)
            .current_dir(cwd)
            .arg(if self.shell.mode == "login" {
                "-lc"
            } else {
                "-c"
            })
            .arg(self.prepared(command));
        cmd
    }

    pub(crate) fn probe(&self, cwd: &Path, command: &str) -> Result<String> {
        let r = output(&mut self.shell_command(cwd, command), 5)?;
        ensure!(r.status.success(), "Shell probe failed");
        Ok(String::from_utf8_lossy(&r.stdout).trim().into())
    }

    /// Run the doctor's fixed probe inside a Tokio blocking task.
    pub fn shell_diagnostics(&self) -> Result<String> {
        self.diagnostics(&env::current_dir()?)
    }

    fn diagnostics(&self, cwd: &Path) -> Result<String> {
        self.probe(cwd,r#"
printf 'Executor PATH: %s\n' "$PATH"
for tool in tmux opencode cargo uv bun npm mise; do
    printf '%s=%s\n' "$tool" "$(command -v "$tool" 2>/dev/null || true)"
done
if systemctl --user show-environment >/dev/null 2>&1; then echo user_systemd=available; else echo user_systemd=unavailable; fi
if sudo -n true >/dev/null 2>&1; then echo privilege_escalation=available; else echo privilege_escalation=unavailable; fi"#)
    }

    pub(crate) fn runtime(&self, cwd: &Path) -> Value {
        let probe = self.diagnostics(cwd);
        let fields: BTreeMap<_, _> = probe
            .as_deref()
            .unwrap_or_default()
            .lines()
            .filter_map(|s| s.split_once('='))
            .collect();
        let mut runtime = json!({"shellPath":self.shell.path,"shellMode":self.shell.mode,"tmux":fields.get("tmux").is_some_and(|s|!s.is_empty()),
            "userSystemd":fields.get("user_systemd")==Some(&"available"),"privilegeEscalation":fields.get("privilege_escalation").copied().unwrap_or("unknown"),
            "filteredSecretNames":self.secrets});
        if let Some(path) = fields.get("opencode").filter(|p| !p.is_empty()) {
            runtime["opencode"] = json!(path);
        }
        runtime
    }

    pub(crate) fn shell_tool(
        &self,
        cwd: &Path,
        args: &Value,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let timeout = args["timeout"].as_f64().unwrap_or(30.);
        let mut log = tempfile::NamedTempFile::new()?;
        let mut cmd = self.shell_command(cwd, field(args, "command"));
        cmd.stdin(Stdio::null())
            .stdout(log.as_file().try_clone()?)
            .stderr(log.as_file().try_clone()?)
            .process_group(0);
        ensure!(!cancel.is_cancelled(), "Command aborted");
        let mut child = cmd.kill_on_drop(true).spawn()?;
        let pid = child.id().context("Missing child process")?;
        let status = Handle::current().block_on(async {
            tokio::select! {
                result=child.wait()=>return result.map(Some),
                _=cancel.cancelled()=>{},
                _=tokio::time::sleep(Duration::from_secs_f64(timeout))=>{},
            }
            // The unreaped leader owns this new process group. Kill its children
            // as well, so cancellation cannot leave the command running.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
            child.wait().await.map(|_| None)
        })?;
        let size = log.as_file().metadata()?.len();
        let start = size.saturating_sub(50 * 1024);
        log.seek(SeekFrom::Start(start))?;
        let mut buf = Vec::new();
        log.by_ref().take(50 * 1024).read_to_end(&mut buf)?;
        let raw = String::from_utf8_lossy(&buf);
        let skip = raw.lines().count().saturating_sub(2000);
        let mut out = raw.split_inclusive('\n').skip(skip).collect::<String>();
        let mut details = Value::Null;
        if skip > 0 || start > 0 {
            let (_, path) = log.keep()?;
            details = json!({"fullOutputPath":path,"truncation":{"truncated":true,"totalBytes":size,"outputBytes":out.len(),"outputLines":out.lines().count(),"truncatedBy":if start>0{"bytes"}else{"lines"}}});
            out.push_str(&format!(
                "\n\n[Showing last {} lines. Full output: {}]",
                out.lines().count(),
                path.display()
            ));
        }
        if out.is_empty() && status.is_some() {
            out = "(no output)".into();
        }
        let Some(exit) = status else {
            if cancel.is_cancelled() {
                bail!("{out}\n\nCommand aborted");
            }
            bail!("{out}\n\nCommand timed out after {timeout} seconds")
        };
        ensure!(
            exit.success(),
            "{out}\n\nCommand exited with code {}",
            exit.code().unwrap_or(1)
        );
        let mut result = text(out);
        if !details.is_null() {
            result["details"] = details;
        }
        Ok(result)
    }
}

pub(crate) fn graphical(key: &str) -> bool {
    GUI.contains(&key)
}
