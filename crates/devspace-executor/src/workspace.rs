use crate::{
    Config, Core,
    config::{clean, expand, target},
    discovery, field, now, path_str, response, review,
};
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::mpsc,
};
use uuid::Uuid;

pub(super) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(include_str!("workspace.sql"))?;
    // Legacy databases predate managed sessions. Only append columns; their
    // names, text booleans and defaults must also work in the TS store.
    for (column, definition) in [
        ("canonical_root", "text"),
        ("root_policy_id", "text"),
        ("mode", "text not null default 'checkout'"),
        ("source_root", "text"),
        ("source_canonical_root", "text"),
        ("strategy", "text"),
        ("source_dirty", "text not null default 'false'"),
        ("managed_device", "text"),
        ("managed_inode", "text"),
        ("base_ref", "text"),
        ("base_sha", "text"),
        ("managed", "text not null default 'false'"),
    ] {
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('workspace_sessions') WHERE name=?)",
            [column],
            |r| r.get::<_, bool>(0),
        )? {
            db.execute_batch(&format!(
                "ALTER TABLE workspace_sessions ADD COLUMN {column} {definition}"
            ))?;
        }
    }
    Ok(())
}

pub(super) struct Workspace {
    pub id: String,
    pub root: PathBuf,
    pub canonical: PathBuf,
    pub writable: bool,
    mode: String,
    policy: String,
    managed: Option<Managed>,
}
struct Managed {
    source: PathBuf,
    source_canonical: PathBuf,
    strategy: String,
    base: String,
    sha: String,
    dirty: bool,
    device: String,
    inode: String,
}

impl Workspace {
    fn row(r: &Row) -> rusqlite::Result<Self> {
        let string = |key: &str| {
            r.get::<_, Option<String>>(key)
                .map(Option::unwrap_or_default)
        };
        let mode = string("mode")?;
        let managed = if mode == "checkout" {
            None
        } else {
            Some(Managed {
                source: string("source_root")?.into(),
                source_canonical: string("source_canonical_root")?.into(),
                strategy: string("strategy")?,
                base: string("base_ref")?,
                sha: string("base_sha")?,
                dirty: string("source_dirty")? == "true",
                device: string("managed_device")?,
                inode: string("managed_inode")?,
            })
        };
        Ok(Self {
            id: string("id")?,
            root: string("root")?.into(),
            canonical: string("canonical_root")?.into(),
            writable: string("managed")? == "true",
            policy: string("root_policy_id")?,
            managed,
            mode,
        })
    }

    fn save(&self, db: &Connection) -> Result<()> {
        let m = self.managed.as_ref();
        db.execute("INSERT INTO workspace_sessions
        (id,root,canonical_root,root_policy_id,mode,source_root,source_canonical_root,strategy,source_dirty,managed_device,managed_inode,base_ref,base_sha,managed,created_at,last_used_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?15,?15)",params![
            self.id,path_str(&self.root)?,path_str(&self.canonical)?,self.policy,self.mode,
            m.map(|x|path_str(&x.source)).transpose()?,m.map(|x|path_str(&x.source_canonical)).transpose()?,m.map(|x|&x.strategy),
            m.is_some_and(|x|x.dirty).to_string(),m.map(|x|&x.device),m.map(|x|&x.inode),m.map(|x|&x.base),m.map(|x|&x.sha),m.is_some().to_string(),now()
        ])?;
        Ok(())
    }

    pub fn resolve(&self, c: &Config, input: &str, write: bool) -> Result<(PathBuf, PathBuf)> {
        let logical = clean(&self.root.join(expand(input)));
        ensure!(
            logical.starts_with(&self.root),
            "Path is outside workspace root: {input}"
        );
        let physical = target(&logical)?;
        if physical.starts_with(&self.canonical) {
            ensure!(!write || self.writable, "Workspace is read-only: {input}");
        } else {
            c.policy(&physical, write)?;
        }
        Ok((logical, physical))
    }
    pub fn cwd(&self, c: &Config, a: &Value) -> Result<PathBuf> {
        let (logical, _) = self.resolve(c, field(a, "workingDirectory"), false)?;
        ensure!(logical.is_dir(), "Working directory does not exist");
        Ok(logical)
    }

    fn verify(&self, c: &Config, m: &Managed) -> Result<()> {
        let parent = c.trees.canonicalize()?;
        let path = self.root.canonicalize()?;
        ensure!(
            self.writable
                && self.root.starts_with(&c.trees)
                && path.starts_with(&parent)
                && path != parent
                && path == self.canonical,
            "Stored managed workspace identity changed or outside configured managed root"
        );
        let meta = path.metadata()?;
        ensure!(
            meta.is_dir()
                && meta.dev().to_string() == m.device
                && meta.ino().to_string() == m.inode,
            "Stored managed workspace filesystem identity changed"
        );
        Ok(())
    }

    // Only delete the original, unchanged checkout. A clean detached HEAD
    // can still contain new commits that exist nowhere else.
    fn cleanup(&self, c: &Config) -> Result<bool> {
        let Some(m) = &self.managed else {
            return Ok(false);
        };
        self.verify(c, m)?;
        let git = |args: &[&str]| c.git(&self.canonical, args);
        if !git(&[
            "status",
            "--porcelain=v1",
            "--untracked-files=all",
            "--ignored",
        ])?
        .is_empty()
            || git(&["rev-parse", "HEAD"])? != m.sha
        {
            return Ok(true);
        }
        ensure!(
            PathBuf::from(git(&["rev-parse", "--show-toplevel"])?).canonicalize()?
                == self.canonical,
            "Managed repository changed"
        );
        self.verify(c, m)?;
        match m.strategy.as_str() {
            "clone" => {
                ensure!(
                    self.canonical.join(".git").is_dir(),
                    "Stored clone identity changed"
                );
                fs::remove_dir_all(&self.canonical)?;
            }
            "worktree" => {
                ensure!(
                    !m.source.as_os_str().is_empty()
                        && m.source.canonicalize()? == m.source_canonical,
                    "Source repository identity changed"
                );
                c.git(
                    &m.source_canonical,
                    &["worktree", "remove", path_str(&self.root)?],
                )?;
            }
            _ => bail!("Unknown managed strategy"),
        }
        Ok(false)
    }

    fn summary(&self, caps: &Value) -> Value {
        json!({"workspaceId":self.id,"root":self.root,"canonicalRoot":self.canonical,"mode":self.mode,"capabilities":caps})
    }
    fn lines(&self, caps: &Value, opened: bool) -> Vec<String> {
        let mut lines: Vec<String> = caps["warnings"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        lines.extend([
            format!(
                "{} {}",
                if opened {
                    "Opened workspace"
                } else {
                    "Workspace"
                },
                self.id
            ),
            format!("Root: {}", self.root.display()),
            format!("Canonical root: {}", self.canonical.display()),
            format!("Mode: {}", self.mode),
            format!("Access: {}", field(caps, "fileAccess")),
        ]);
        lines
    }
}

fn probe_write(dir: &Path) -> bool {
    tempfile::Builder::new()
        .prefix(".devspace-probe-")
        .tempfile_in(dir)
        .is_ok()
}

impl Config {
    fn create_managed(&self, path: &Path, mode: &str, base: &str) -> Result<Workspace> {
        let (_, entry) = self.authorize(path, mode == "worktree")?;
        let source_canonical = PathBuf::from(
            self.git(path, &["rev-parse", "--show-toplevel"])
                .context("Cannot open workspace outside a Git repository")?,
        )
        .canonicalize()?;
        let policy = self.policy(&source_canonical, mode == "worktree")?;
        let mut source = policy.logical[0].clone();
        source.extend(
            source_canonical
                .strip_prefix(&policy.canonical)?
                .components(),
        );
        ensure!(
            source.canonicalize()? == source_canonical,
            "Source repository identity changed"
        );
        let git = |args: &[&str]| self.git(&source, args);
        let sha = git(&[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{base}^{{commit}}"),
        ])
        .context("baseRef does not resolve to a commit")?;
        let dirty = !git(&["status", "--porcelain=v1"])?.is_empty();
        let common = source.join(git(&["rev-parse", "--git-common-dir"])?);
        let clone =
            mode == "isolated" && !(entry.writable && policy.writable && probe_write(&common));
        fs::create_dir_all(&self.trees)?;
        let name = source
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .chars()
            .take(80)
            .map(|c| {
                if c.is_ascii_alphanumeric() || "._-".contains(c) {
                    c
                } else {
                    '-'
                }
            })
            .collect::<String>();
        let tmp = tempfile::Builder::new()
            .prefix(&format!("{name}-"))
            .tempdir_in(&self.trees)?;
        let root = tmp.path().to_owned();
        if clone {
            git(&[
                "clone",
                "--no-local",
                "--no-checkout",
                "--",
                path_str(&source)?,
                path_str(&root)?,
            ])?;
            self.git(&root, &["checkout", "--detach", &sha])?;
            let origin = git(&["remote", "get-url", "origin"]).unwrap_or_default();
            if origin.contains(':') && !origin.starts_with("file:") && !origin.starts_with('/') {
                self.git(&root, &["remote", "set-url", "origin", &origin])?;
            } else {
                self.git(&root, &["remote", "remove", "origin"])?;
            }
        } else {
            git(&["worktree", "add", "--detach", path_str(&root)?, &sha])?;
        }
        let canonical = root.canonicalize()?;
        let meta = canonical.metadata()?;
        let managed = Managed {
            source,
            source_canonical,
            strategy: if clone { "clone" } else { "worktree" }.into(),
            base: base.into(),
            sha,
            dirty,
            device: meta.dev().to_string(),
            inode: meta.ino().to_string(),
        };
        Ok(Workspace {
            id: format!("ws_{}", Uuid::new_v4()),
            root: tmp.keep(),
            canonical,
            writable: true,
            mode: mode.into(),
            policy: format!("managed-{mode}"),
            managed: Some(managed),
        })
    }

    fn git_capabilities(&self, w: &Workspace) -> Result<Value> {
        let git = |args: &[&str]| self.git(&w.root, args);
        let top = git(&["rev-parse", "--show-toplevel"])?;
        let common = w
            .root
            .join(git(&["rev-parse", "--git-common-dir"])?)
            .canonicalize()?;
        let head = git(&["rev-parse", "HEAD"])?;
        let dirty = !git(&["status", "--porcelain=v1"])?.is_empty();
        let writable = w.writable && probe_write(&common);
        let clone = self
            .trees
            .ancestors()
            .find(|p| p.exists())
            .is_some_and(probe_write);
        let mut result = json!({"repositoryRoot":top,"commonDirectory":common,"head":head,"dirty":dirty,
            "worktreeAvailable":writable&&clone,"cloneAvailable":clone,"gitMetadataWritable":writable});
        if let Ok(branch) = git(&["symbolic-ref", "--quiet", "--short", "HEAD"]) {
            result["branch"] = json!(branch);
        }
        Ok(result)
    }

    fn capabilities(&self, w: &Workspace) -> Value {
        let runtime = self.runtime(&w.root);
        let mount_ro = mount_read_only(&w.canonical);
        let writable = w.writable && !mount_ro && probe_write(&w.canonical);
        let git = self.git_capabilities(w).ok();
        let mut warnings = vec![];
        if !writable {
            warnings.push("Checkout is read-only. Reopen with mode=\"isolated\" when writable isolated workspaces are available.");
        } else if git
            .as_ref()
            .is_some_and(|g| g["gitMetadataWritable"] == false)
        {
            warnings.push("Checkout files are writable but Git metadata is read-only. A managed worktree cannot be created from this source.");
        }
        if runtime["privilegeEscalation"] == "available" {
            warnings.push("Shell execution is root-capable through the host sudo policy.");
        }
        let mut result = json!({"logicalRoot":w.root,"canonicalRoot":w.canonical,"fileAccess":if writable{"read-write"}else{"read-only"},
            "mountReadOnly":mount_ro,"runtime":runtime,"warnings":warnings});
        if let Some(git) = git {
            result["git"] = git;
        }
        result
    }
}

fn mount_read_only(path: &Path) -> bool {
    let Ok(data) = fs::read_to_string("/proc/self/mountinfo") else {
        return false;
    };
    data.lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let mount = fields
                .nth(4)?
                .replace("\\040", " ")
                .replace("\\011", "\t")
                .replace("\\134", "\\");
            let ro = fields.next()?.split(',').any(|v| v == "ro");
            path.starts_with(&mount).then_some((mount.len(), ro))
        })
        .max_by_key(|(len, _)| *len)
        .is_some_and(|(_, ro)| ro)
}

pub(super) struct PendingTouch {
    id: String,
    done: mpsc::Sender<Result<(), String>>,
}

fn commit_touches(db: &mut Connection, first: &str, waiting: &[PendingTouch]) -> Result<()> {
    const UPDATE: &str = "UPDATE workspace_sessions SET last_used_at=? WHERE id=?";
    if waiting.is_empty() {
        db.prepare_cached(UPDATE)?.execute((now(), first))?;
        return Ok(());
    }

    let tx = db.transaction()?;
    {
        let mut update = tx.prepare_cached(UPDATE)?;
        update.execute((now(), first))?;
        for touch in waiting {
            update.execute((now(), &touch.id))?;
        }
    }
    tx.commit()?;
    Ok(())
}

impl Core {
    pub(super) fn touch_workspace(&self, id: &str) -> Result<()> {
        // The first caller takes the writer immediately. Only callers arriving
        // while it waits for the writer join its transaction, in arrival order.
        let mut pending = self.pending_touches.lock().unwrap();
        if let Some(waiting) = pending.as_mut() {
            let (done, reply) = mpsc::channel();
            waiting.push(PendingTouch {
                id: id.into(),
                done,
            });
            drop(pending);
            return reply.recv()?.map_err(anyhow::Error::msg);
        }
        *pending = Some(Vec::new());
        drop(pending);

        // Detach the group even if a previous writer panicked. No caller
        // should join a queue whose leader has already returned.
        let db = self.touch_db.lock();
        let waiting = self.pending_touches.lock().unwrap().take().unwrap();
        let result = db
            .map_err(|_| anyhow::anyhow!("Workspace timestamp writer unavailable"))
            .and_then(|mut db| commit_touches(&mut db, id, &waiting));
        for touch in waiting {
            let _ = touch
                .done
                .send(result.as_ref().map(|_| ()).map_err(ToString::to_string));
        }
        result
    }

    pub(super) fn session(&self, db: &Connection, id: &str) -> Result<Workspace> {
        let (w, status) = db
            .query_row("SELECT * FROM workspace_sessions WHERE id=?", [id], |row| {
                Ok((Workspace::row(row)?, row.get::<_, String>("status")?))
            })
            .optional()?
            .with_context(|| format!("Unknown workspaceId: {id}. Call open_workspace first."))?;
        ensure!(status == "active", "Workspace is not active: {id}");
        Ok(w)
    }

    pub(super) fn restore(&self, db: &Connection, id: &str) -> Result<Workspace> {
        let mut w = self.session(db, id)?;
        if let Some(m) = &w.managed {
            w.verify(&self.config, m)?;
        } else {
            let (canonical, p) = self.config.authorize(&w.root, false)?;
            ensure!(
                canonical.is_dir()
                    && (w.canonical.as_os_str().is_empty() || w.canonical == canonical),
                "Stored workspace canonical root changed"
            );
            ensure!(
                w.policy.is_empty() || w.policy == p.id,
                "Stored workspace root policy is no longer configured"
            );
            w.writable = p.writable;
            w.canonical = canonical;
        }
        Ok(w)
    }

    fn checkout(&self, db: &Connection, root: PathBuf, a: &Value) -> Result<Workspace> {
        let c = &self.config;
        if a["create"] == true {
            let (canonical, _) = c.authorize(&root, true)?;
            fs::create_dir_all(canonical)?;
        }
        let (canonical, p) = c.authorize(&root, a["create"] == true)?;
        ensure!(
            canonical.exists(),
            "Path does not exist: {}. Pass create=true to create it explicitly.",
            root.display()
        );
        ensure!(canonical.is_dir(), "Workspace root must be a directory");
        let _registration = self.checkout_registration.lock().unwrap();
        if a["fresh"] != true {
            let existing = db
                .query_row(
                    "SELECT id FROM workspace_sessions
                 WHERE status='active' AND mode='checkout' AND root=? AND canonical_root=?
                 ORDER BY last_used_at DESC LIMIT 1",
                    (path_str(&root)?, path_str(&canonical)?),
                    |r| r.get::<_, String>(0),
                )
                .optional()?;
            if let Some(id) = existing {
                let w = self.restore(db, &id)?;
                self.touch_workspace(&id)?;
                return Ok(w);
            }
        }
        let w = Workspace {
            id: format!("ws_{}", Uuid::new_v4()),
            root,
            canonical,
            writable: p.writable,
            mode: "checkout".into(),
            policy: p.id.clone(),
            managed: None,
        };
        w.save(db)?;
        Ok(w)
    }

    pub(super) fn open(&self, db: &Connection, a: &Value) -> Result<Value> {
        let c = &self.config;
        let mode = a["mode"].as_str().unwrap_or("checkout");
        let root = clean(&env::current_dir()?.join(expand(field(a, "path"))));
        let w = if mode == "checkout" {
            self.checkout(db, root, a)?
        } else {
            ensure!(
                a["create"] != true,
                "create is only valid for checkout mode"
            );
            ensure!(a["fresh"] != true, "fresh is only valid for checkout mode");
            let w = c.create_managed(&root, mode, a["baseRef"].as_str().unwrap_or("HEAD"))?;
            if let Err(e) = w.save(db) {
                w.cleanup(c)?;
                return Err(e);
            }
            w
        };
        let locks = self.locks(&w.id);
        let _lease = locks.lifecycle.read().unwrap();
        // An existing checkout could have closed between lookup and lease acquisition.
        self.session(db, &w.id)?;
        let caps = c.capabilities(&w);
        let mut result = w.summary(&caps);
        if let Some(m) = &w.managed {
            result["sourceRoot"] = json!(m.source);
            result["worktree"] = json!({"path":w.root,"sourceCanonicalRoot":m.source_canonical,"strategy":m.strategy,"baseRef":m.base,"baseSha":m.sha,"dirtySource":m.dirty,"detached":true,"managed":true});
        }
        {
            let _guard = locks.review.lock().unwrap();
            review::initialize(c, &w);
        }
        let mut lines = w.lines(&caps, true);
        discovery::populate(self, &w, &mut result, &mut lines);
        Ok(response(lines.join("\n"), result))
    }

    pub(super) fn status(
        &self,
        db: &Connection,
        w: &Workspace,
        locks: &crate::WorkspaceLocks,
    ) -> Result<Value> {
        let c = &self.config;
        let caps = c.capabilities(w);
        let mut result = w.summary(&caps);
        let terminals = self.terminal.lock().unwrap().status(c, db, &w.id, None)?;
        let _guard = locks.review.lock().unwrap();
        let review = review::initialize(c, w);
        let mut lines = w.lines(&caps, false);
        lines.push(if let Some(git) = caps.get("git") {
            format!(
                "Git: {} {} {}",
                git["branch"].as_str().unwrap_or("detached"),
                field(git, "head"),
                if git["dirty"] == true {
                    "dirty"
                } else {
                    "clean"
                }
            )
        } else {
            "Git: not a repository".into()
        });
        let rt = &caps["runtime"];
        let availability = |key: &str| {
            if rt[key] == true {
                "available"
            } else {
                "unavailable"
            }
        };
        lines.extend([
            format!("Shell: {} ({})", c.shell.path, c.shell.mode),
            format!("tmux: {}", availability("tmux")),
            format!(
                "OpenCode: {}",
                rt["opencode"].as_str().unwrap_or("unavailable")
            ),
            format!("User systemd: {}", availability("userSystemd")),
            format!("Privilege escalation: {}", field(rt, "privilegeEscalation")),
            format!(
                "Terminals: {} active",
                terminals.iter().filter(|t| t["status"] == "active").count()
            ),
            format!(
                "Review checkpoint: {}",
                review["diagnostic"].as_str().unwrap_or("ready")
            ),
        ]);
        result["review"] = review;
        result["terminals"] = json!(terminals);
        Ok(response(lines.join("\n"), result))
    }

    pub(super) fn close(&self, db: &Connection, w: &Workspace, busy: bool) -> Result<Value> {
        let id = &w.id;
        let mut ws =
            json!({"workspaceId":id,"mode":w.mode,"closed":false,"removed":false,"dirty":false});
        let mut terminals = json!({"closed":[],"retained":[]});
        let message = if busy {
            ws["reason"] = json!("other workspace operations are still active");
            format!("Workspace {id} remains open because other operations are active.")
        } else {
            terminals = self
                .terminal
                .lock()
                .unwrap()
                .close_workspace(&self.config, db, id)?;
            let retained = terminals["retained"].as_array().unwrap();
            if !retained.is_empty() {
                ws["reason"] =
                    json!("retained terminals must be closed before the workspace can close");
                format!(
                    "Workspace {id} remains open because retained terminals are active: {}.",
                    retained
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            } else {
                let reason = match w.cleanup(&self.config) {
                    Ok(true) => {
                        ws["dirty"] = json!(true);
                        Some(
                            "managed workspace contains uncommitted changes or new commits"
                                .to_owned(),
                        )
                    }
                    Err(e) => Some(e.to_string()),
                    Ok(false) => None,
                };
                db.execute(
                    "UPDATE workspace_sessions SET status='closed',last_used_at=? WHERE id=?",
                    (now(), id),
                )?;
                self.transfers.close(id);
                self.skills.lock().unwrap().remove(id);
                review::remove(&self.config, id)?;
                ws["closed"] = json!(true);
                if let Some(reason) = reason {
                    ws["retainedPath"] = json!(w.root);
                    ws["reason"] = json!(reason);
                    format!(
                        "Closed workspace {id}. Retained {}: {reason}.",
                        w.root.display()
                    )
                } else {
                    ws["removed"] = json!(w.managed.is_some());
                    format!(
                        "Closed workspace {id}{}.",
                        if w.managed.is_some() {
                            " and removed its clean managed checkout"
                        } else {
                            ""
                        }
                    )
                }
            }
        };
        Ok(response(
            message,
            json!({"workspace":ws,"terminals":terminals}),
        ))
    }

    pub(super) fn maintain_workspaces(&self, db: &Connection, at: DateTime<Utc>) -> Result<()> {
        let c = &self.config;
        let mut stmt = db.prepare(
            "SELECT * FROM workspace_sessions w WHERE NOT EXISTS (
               SELECT 1 FROM terminal_sessions t WHERE t.workspace_session_id=w.id AND t.status='active'
             )"
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    Workspace::row(r)?,
                    r.get::<_, String>("status")?,
                    r.get::<_, String>("last_used_at")?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (w, status, last) in rows {
            let ttl = match status.as_str() {
                "closed" => c.closed_session_ttl_seconds,
                "active" if w.mode == "checkout" => c.checkout_idle_ttl_seconds,
                "active" => c.isolated_idle_ttl_seconds,
                _ => continue,
            };
            let Ok(then) = DateTime::parse_from_rfc3339(&last) else {
                continue;
            };
            if at.signed_duration_since(then).num_seconds() < ttl {
                continue;
            }
            let locks = self.locks(&w.id);
            let Ok(_exclusive) = locks.lifecycle.try_write() else {
                continue;
            };
            // Revalidate the snapshot after claiming this workspace. A call
            // could have touched it or started a terminal since the query.
            let unchanged=db.query_row(
                "SELECT EXISTS(SELECT 1 FROM workspace_sessions w
                 WHERE id=? AND status=? AND last_used_at=? AND NOT EXISTS (
                     SELECT 1 FROM terminal_sessions t WHERE t.workspace_session_id=w.id AND t.status='active'
                 ))",
                (&w.id,&status,&last),|r| r.get::<_,bool>(0)
            )?;
            if !unchanged {
                continue;
            }
            if status == "active" && w.managed.is_some() && !matches!(w.cleanup(c), Ok(false)) {
                continue;
            }
            review::remove(c, &w.id)?;
            self.transfers.close(&w.id);
            self.skills.lock().unwrap().remove(&w.id);
            db.execute("DELETE FROM workspace_sessions WHERE id=?", [w.id])?;
        }
        Ok(())
    }
}
