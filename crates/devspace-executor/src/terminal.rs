use crate::{
    Config, digest, field, now, path_str,
    process::{graphical, output},
    response, timestamp,
    workspace::Workspace,
};
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, TimeDelta, Utc};
use rusqlite::{Connection, Row, params};
use serde_json::{Value, json};
use std::{fs, io::Write, os::unix::fs::PermissionsExt, process::Output, thread, time::Duration};
use tokio::process::Command;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Backend {
    tmux: Option<String>,
    persistent: Option<bool>,
}
struct Session {
    id: String,
    workspace: String,
    backend: String,
    active: bool,
    retained: bool,
    last: String,
    public: Value,
}
fn session(r: &Row) -> rusqlite::Result<Session> {
    let get = |key: &str| r.get::<_, String>(key);
    let id = get("id")?;
    let workspace = get("workspace_session_id")?;
    let retained = get("retain_on_workspace_close")? == "true";
    let last = get("last_used_at")?;
    let status = get("status")?;
    let mut public = json!({"terminalId":id,"workspaceId":workspace,"commandSummary":get("command_summary")?,
        "workingDirectory":get("working_directory")?,"status":status,"cols":r.get::<_,i64>("cols")?,"rows":r.get::<_,i64>("rows")?,
        "retainOnWorkspaceClose":retained,"createdAt":get("created_at")?,"lastUsedAt":last});
    if let Some(closed) = r.get::<_, Option<String>>("closed_at")? {
        public["closedAt"] = json!(closed);
    }
    Ok(Session {
        id,
        workspace,
        backend: get("backend_session_name")?,
        active: status == "active",
        retained,
        last,
        public,
    })
}

fn sessions(db: &Connection, workspace: Option<&str>, active: bool) -> Result<Vec<Session>> {
    let mut stmt=db.prepare("SELECT * FROM terminal_sessions WHERE (?1 IS NULL OR workspace_session_id=?1) AND (?2=0 OR status='active') ORDER BY last_used_at DESC")?;
    Ok(stmt
        .query_map((workspace, active), session)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
fn get(db: &Connection, w: &str, id: &str) -> Result<Session> {
    db.query_row(
        "SELECT * FROM terminal_sessions WHERE workspace_session_id=? AND id=?",
        (w, id),
        session,
    )
    .with_context(|| format!("Unknown terminalId for this workspace: {id}"))
}
fn mark(db: &Connection, id: &str, status: &str) -> Result<()> {
    db.execute(
        "UPDATE terminal_sessions SET status=?1,last_used_at=?2,closed_at=?2 WHERE id=?3",
        (status, now(), id),
    )?;
    Ok(())
}

fn summary(command: &str) -> String {
    let command = command.trim();
    let assignment =
        regex::Regex::new(r#"^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+"#).unwrap();
    let command = assignment.replace(command, "");
    let exe = command
        .split(|ch: char| ch.is_whitespace() || ";&|".contains(ch))
        .next()
        .filter(|s| !s.is_empty() && !s.contains('='))
        .unwrap_or("command");
    if command == exe {
        exe.chars().take(200).collect()
    } else {
        format!("{} ...", exe.chars().take(196).collect::<String>())
    }
}

impl Backend {
    fn persistent(&mut self, c: &Config) -> bool {
        *self.persistent.get_or_insert_with(|| {
            c.terminals.use_user_systemd
                && c.probe(&c.state, "systemctl --user show-environment >/dev/null")
                    .is_ok()
        })
    }
    fn path(&mut self, c: &Config) -> Result<String> {
        if self.tmux.is_none() {
            let tmux = c
                .probe(&c.state, "command -v tmux")
                .context("tmux is not available in the configured shell environment")?;
            self.tmux = Some(tmux.lines().last().context("Missing tmux")?.to_owned());
        }
        Ok(self.tmux.clone().unwrap())
    }
    fn run(&mut self, c: &Config, args: &[&str]) -> Result<Output> {
        let tmux = self.path(c)?;
        output(
            Command::new(tmux)
                .env_clear()
                .envs(c.environment())
                .arg("-S")
                .arg(c.terminals.runtime_dir.join("tmux.sock"))
                .args(args),
            10,
        )
    }
    fn exec(&mut self, c: &Config, args: &[&str]) -> Result<String> {
        let r = self.run(c, args)?;
        ensure!(
            r.status.success(),
            "tmux {} failed: {}",
            args[0],
            String::from_utf8_lossy(&r.stderr).trim()
        );
        Ok(String::from_utf8_lossy(&r.stdout).into())
    }
    fn exists(&mut self, c: &Config, name: &str) -> Result<bool> {
        let r = self.run(c, &["has-session", "-t", name])?;
        ensure!(
            matches!(r.status.code(), Some(0 | 1)),
            "Unable to verify tmux session"
        );
        Ok(r.status.success())
    }
    fn reconcile(&mut self, c: &Config, db: &Connection) -> Result<()> {
        for s in sessions(db, None, true)? {
            if !self.exists(c, &s.backend)? {
                mark(db, &s.id, "dead")?;
            }
        }
        Ok(())
    }
    fn launch(&mut self, c: &Config, args: &[&str], name: &str) -> Result<()> {
        if self.persistent(c) && !self.run(c, &["list-sessions"])?.status.success() {
            let socket = c.terminals.runtime_dir.join("tmux.sock");
            let unit = format!("devspace-tmux-{}", &digest(path_str(&socket)?)[..16]);
            let vars = c.environment();
            let mut file = tempfile::NamedTempFile::new_in(&c.terminals.runtime_dir)?;
            for (key, value) in &vars {
                if !value.contains(['\n', '\r'])
                    && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                {
                    writeln!(file, "{key}={}", json!(value))?;
                }
            }
            file.flush()?;
            let result = output(
                Command::new("systemd-run")
                    .env_clear()
                    .envs(vars)
                    .args(["--user", "--quiet", "--collect"])
                    .arg(format!("--unit={unit}"))
                    .arg("--property=Type=forking")
                    .arg(format!(
                        "--property=EnvironmentFile={}",
                        file.path().display()
                    ))
                    .arg(format!(
                        "--property=UnsetEnvironment={}",
                        c.secrets.iter().cloned().collect::<Vec<_>>().join(" ")
                    ))
                    .arg("--")
                    .arg(self.path(c)?)
                    .arg("-S")
                    .arg(socket)
                    .args(args),
                10,
            );
            if result.is_ok_and(|r| r.status.success()) || self.exists(c, name)? {
                return Ok(());
            }
            self.persistent = Some(false);
        }
        self.exec(c, args)?;
        Ok(())
    }

    fn start(&mut self, c: &Config, db: &Connection, w: &Workspace, a: &Value) -> Result<String> {
        let cmd = field(a, "command").trim();
        ensure!(
            !cmd.is_empty() && cmd.len() <= 128 * 1024,
            "Invalid terminal command size"
        );
        let cwd = w.cwd(c, a)?;
        let cfg = &c.terminals;
        fs::create_dir_all(&cfg.runtime_dir)?;
        fs::set_permissions(&cfg.runtime_dir, fs::Permissions::from_mode(0o700))?;
        self.reconcile(c, db)?;
        let active = sessions(db, None, true)?;
        ensure!(
            active.iter().filter(|s| s.workspace == w.id).count() < cfg.max_per_workspace,
            "Workspace terminal limit reached ({})",
            cfg.max_per_workspace
        );
        ensure!(
            active.len() < cfg.max_total,
            "Executor terminal limit reached ({})",
            cfg.max_total
        );
        let id = format!("term_{}", Uuid::new_v4());
        let name = format!("dsp-{}", &digest(&id)[..20]);
        let mode = a["shellMode"].as_str().unwrap_or(&c.shell.mode);
        let cols = a["cols"].as_i64().unwrap_or(160);
        let rows = a["rows"].as_i64().unwrap_or(50);
        let prepared = c.prepared(cmd);
        let size = [cols.to_string(), rows.to_string()];
        let mut args = vec![
            "new-session",
            "-d",
            "-s",
            &name,
            "-x",
            &size[0],
            "-y",
            &size[1],
            "-c",
            path_str(&cwd)?,
        ];
        let gui: Vec<_> = c
            .environment()
            .into_iter()
            .filter(|(k, _)| graphical(k))
            .map(|(k, v)| format!("{k}={v}"))
            .collect();
        for pair in &gui {
            args.extend(["-e", pair]);
        }
        args.extend([
            "--",
            &c.shell.path,
            if mode == "login" { "-lc" } else { "-c" },
            &prepared,
        ]);
        self.launch(c, &args, &name)?;
        let saved = db.execute(
            "INSERT INTO terminal_sessions
             (id,workspace_session_id,backend_session_name,command_summary,working_directory,
              cols,rows,retain_on_workspace_close,created_at,last_used_at)
             VALUES(?,?,?,?,?,?,?,?,?9,?9)",
            params![
                id,
                w.id,
                name,
                summary(cmd),
                path_str(&cwd)?,
                cols,
                rows,
                (a["retainOnWorkspaceClose"] == true).to_string(),
                now()
            ],
        );
        if let Err(e) = saved {
            self.kill(c, &name, true)?;
            return Err(e.into());
        }
        Ok(id)
    }
    fn kill(&mut self, c: &Config, name: &str, force: bool) -> Result<()> {
        if !force {
            let _ = self.exec(c, &["send-keys", "-t", name, "C-c"]);
            thread::sleep(Duration::from_millis(500));
        }
        if let Err(e) = self.exec(c, &["kill-session", "-t", name])
            && self.exists(c, name)?
        {
            return Err(e);
        }
        Ok(())
    }
    fn close(&mut self, c: &Config, db: &Connection, s: &Session, force: bool) -> Result<()> {
        if s.active {
            self.kill(c, &s.backend, force)?;
            mark(db, &s.id, "closed")?;
        }
        Ok(())
    }
    pub fn close_workspace(&mut self, c: &Config, db: &Connection, w: &str) -> Result<Value> {
        self.reconcile(c, db)?;
        let (mut closed, mut retained) = (vec![], vec![]);
        for s in sessions(db, Some(w), true)? {
            if s.retained {
                retained.push(s.id);
            } else {
                self.close(c, db, &s, true)?;
                closed.push(s.id);
            }
        }
        Ok(json!({"closed":closed,"retained":retained}))
    }

    pub fn maintenance(&mut self, c: &Config, db: &Connection, at: DateTime<Utc>) -> Result<()> {
        self.reconcile(c, db)?;
        let ttl =
            TimeDelta::try_seconds(c.terminals.idle_ttl_seconds).context("Invalid idle TTL")?;
        let cutoff = at
            .checked_sub_signed(ttl)
            .context("Invalid terminal cutoff")?;
        for s in sessions(db, None, true)? {
            let active: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM workspace_sessions WHERE id=? AND status='active')",
                [&s.workspace],
                |r| r.get(0),
            )?;
            if !active
                || (!s.retained && DateTime::parse_from_rfc3339(&s.last).is_ok_and(|t| t <= cutoff))
            {
                self.close(c, db, &s, true)?;
            }
        }
        db.execute(
            "DELETE FROM terminal_sessions WHERE status<>'active' AND last_used_at<?",
            [timestamp(cutoff)],
        )?;
        Ok(())
    }

    fn public(&mut self, c: &Config, s: Session) -> Value {
        let mut v = s.public;
        v["persistentAcrossDevspaceRestart"] = json!(self.persistent(c));
        v
    }

    pub fn status(
        &mut self,
        c: &Config,
        db: &Connection,
        w: &str,
        id: Option<&str>,
    ) -> Result<Vec<Value>> {
        self.reconcile(c, db)?;
        let rows = if let Some(id) = id {
            let s = get(db, w, id)?;
            ensure!(s.active, "Terminal is not active: {id}");
            vec![s]
        } else {
            sessions(db, Some(w), false)?
        };
        Ok(rows.into_iter().map(|s| self.public(c, s)).collect())
    }

    fn write(&mut self, c: &Config, name: &str, a: &Value) -> Result<()> {
        let input = field(a, "text");
        ensure!(input.len() <= 128 * 1024, "terminal input is too large");
        let keys: Vec<_> = a["keys"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .collect();
        for key in &keys {
            ensure!(
                !key.is_empty()
                    && key.len() <= 32
                    && key
                        .bytes()
                        .enumerate()
                        .all(|(i, b)| b.is_ascii_alphanumeric() || i > 0 && b"_-".contains(&b)),
                "Invalid terminal key: {key}"
            );
        }
        if !input.is_empty() {
            let buf = format!("dsp-{}", Uuid::new_v4().simple());
            self.exec(c, &["set-buffer", "-b", &buf, "--", input])?;
            self.exec(c, &["paste-buffer", "-b", &buf, "-t", name, "-d"])?;
        }
        if !keys.is_empty() {
            let mut args = vec!["send-keys", "-t", name];
            args.extend(keys);
            self.exec(c, &args)?;
        }
        if a["submit"] == true {
            self.exec(c, &["send-keys", "-t", name, "Enter"])?;
        }
        Ok(())
    }

    pub fn execute(
        &mut self,
        c: &Config,
        db: &Connection,
        w: &Workspace,
        tool: &str,
        a: &Value,
    ) -> Result<Value> {
        if tool == "terminal_status" {
            let list = self.status(c, db, &w.id, a["terminalId"].as_str())?;
            let lines = list
                .iter()
                .map(|t| {
                    format!(
                        "{} {} {}x{} {}",
                        field(t, "terminalId"),
                        field(t, "status"),
                        t["cols"],
                        t["rows"],
                        field(t, "commandSummary")
                    )
                })
                .collect::<Vec<_>>();
            return Ok(response(
                if lines.is_empty() {
                    "No terminal sessions for this workspace.".into()
                } else {
                    lines.join("\n")
                },
                json!({"terminals":list}),
            ));
        }
        let id = if tool == "terminal_start" {
            self.start(c, db, w, a)?
        } else {
            field(a, "terminalId").into()
        };
        let mut s = get(db, &w.id, &id)?;
        if tool != "terminal_start" && s.active && !self.exists(c, &s.backend)? {
            mark(db, &id, "dead")?;
            s = get(db, &w.id, &id)?;
        }
        ensure!(
            s.active || tool == "terminal_close",
            "Terminal is not active: {id}"
        );
        let msg = match tool {
            "terminal_start" => format!("Started terminal {id}."),
            "terminal_close" => {
                self.close(c, db, &s, a["force"] == true)?;
                format!("Closed terminal {id}.")
            }
            "terminal_write" => {
                self.write(c, &s.backend, a)?;
                format!("Updated terminal {id}.")
            }
            "terminal_resize" => {
                let (cols, rows) = (a["cols"].as_i64().unwrap(), a["rows"].as_i64().unwrap());
                self.exec(
                    c,
                    &[
                        "resize-window",
                        "-t",
                        &s.backend,
                        "-x",
                        &cols.to_string(),
                        "-y",
                        &rows.to_string(),
                    ],
                )?;
                db.execute(
                    "UPDATE terminal_sessions SET cols=?,rows=? WHERE id=?",
                    (cols, rows, &id),
                )?;
                format!("Resized terminal {id} to {cols}x{rows}.")
            }
            "terminal_read" => {
                let mut args = vec!["capture-pane", "-p", "-J", "-t", &s.backend];
                let lines = format!("-{}", a["lines"].as_i64().unwrap_or(500));
                if a["mode"] == "history" {
                    args.extend(["-S", &lines]);
                }
                let out = self.exec(c, &args)?;
                let start = out.ceil_char_boundary(out.len().saturating_sub(256 * 1024));
                let capture = &out[start..];
                let message = if out.is_empty() {
                    "(no terminal output)".into()
                } else {
                    out[start..].to_owned()
                };
                db.execute(
                    "UPDATE terminal_sessions SET last_used_at=? WHERE id=?",
                    (now(), &id),
                )?;
                return Ok(response(
                    message,
                    json!({"terminal":self.public(c,get(db,&w.id,&id)?),"output":capture,"truncated":start>0}),
                ));
            }
            _ => bail!("Unknown terminal tool"),
        };
        if matches!(tool, "terminal_write" | "terminal_resize") {
            db.execute(
                "UPDATE terminal_sessions SET last_used_at=? WHERE id=?",
                (now(), &id),
            )?;
        }
        Ok(response(
            msg,
            json!({"terminal":self.public(c,get(db,&w.id,&id)?)}),
        ))
    }
}
