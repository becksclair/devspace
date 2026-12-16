use crate::{Config, now, path_str, response, workspace::Workspace};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, fs, io::Write, os::unix::fs::OpenOptionsExt, path::PathBuf};

const OPEN: &str = "refs/devspace/open";
const BASELINE: &str = "refs/devspace/baseline";

fn directory(c: &Config, id: &str) -> Result<PathBuf> {
    ensure!(
        !matches!(id, "" | "." | "..")
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
        "Invalid review id"
    );
    Ok(c.state.join("reviews").join(id))
}
pub(super) fn remove(c: &Config, id: &str) -> Result<()> {
    let path = directory(c, id)?;
    if path.try_exists()? {
        fs::remove_dir_all(path)?;
    }
    Ok(())
}

struct Review<'a> {
    config: &'a Config,
    workspace: &'a Workspace,
    dir: PathBuf,
    parent: String,
}

impl<'a> Review<'a> {
    fn open(config: &'a Config, w: &'a Workspace) -> Result<Self> {
        let dir = directory(config, &w.id)?;
        let git_root = PathBuf::from(
            config
                .git(&w.root, &["rev-parse", "--show-toplevel"])
                .context("workspace is not inside a git repository")?,
        )
        .canonicalize()?;
        let parent = config
            .git(&git_root, &["rev-parse", "--verify", "HEAD^{commit}"])
            .context("repository has no HEAD commit")?;
        let objects = git_root
            .join(config.git(&git_root, &["rev-parse", "--git-path", "objects"])?)
            .canonicalize()?;
        let meta = dir.join("devspace-metadata.json");
        let expected = json!({"version":1,"workspaceId":w.id,"canonicalRoot":w.canonical,"gitRoot":git_root,"sourceObjects":objects,"createdAt":now()});
        if meta.try_exists()? {
            let saved: Value = serde_json::from_slice(&fs::read(&meta)?)?;
            for key in ["workspaceId", "canonicalRoot", "gitRoot", "sourceObjects"] {
                ensure!(
                    saved[key] == expected[key],
                    "Stored review state no longer matches workspace {}",
                    w.id
                );
            }
        } else {
            fs::create_dir_all(dir.parent().unwrap())?;
            if !dir.join("HEAD").try_exists()? {
                config.git(&w.root, &["init", "--bare", path_str(&dir)?])?;
            }
            let mut file = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(meta)?;
            writeln!(file, "{expected}")?;
        }
        let alternates = dir.join("objects/info/alternates");
        if !alternates.try_exists()? {
            let mut file = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(alternates)?;
            writeln!(file, "{}", objects.display())?;
        }
        let review = Self {
            config,
            workspace: w,
            dir,
            parent,
        };
        let refs = review.git(&["for-each-ref", "--format=%(refname)", OPEN, BASELINE])?;
        if !refs.lines().any(|r| r == OPEN) {
            ensure!(refs.is_empty(), "Missing workspace-open review ref");
            let commit = review.snapshot()?;
            review.git(&["update-ref", OPEN, &commit, ""])?;
        }
        if !refs.lines().any(|r| r == BASELINE) {
            review.git(&["update-ref", BASELINE, OPEN, ""])?;
        }
        Ok(review)
    }

    fn git(&self, args: &[&str]) -> Result<String> {
        self.config.git_env(
            &self.workspace.root,
            args,
            &[
                ("GIT_DIR", path_str(&self.dir)?),
                ("GIT_WORK_TREE", path_str(&self.workspace.root)?),
            ],
        )
    }

    fn snapshot(&self) -> Result<String> {
        let index = tempfile::tempdir()?;
        let file = index.path().join("index");
        let env = [
            ("GIT_DIR", path_str(&self.dir)?),
            ("GIT_WORK_TREE", path_str(&self.workspace.root)?),
            ("GIT_INDEX_FILE", path_str(&file)?),
            ("GIT_AUTHOR_NAME", "DevSpace"),
            ("GIT_AUTHOR_EMAIL", "devspace@users.noreply.local"),
            ("GIT_COMMITTER_NAME", "DevSpace"),
            ("GIT_COMMITTER_EMAIL", "devspace@users.noreply.local"),
        ];
        let git = |args: &[&str]| self.config.git_env(&self.workspace.root, args, &env);
        git(&["read-tree", &self.parent])?;
        git(&["add", "-A", "--", "."])?;
        let tree = git(&["write-tree"])?;
        Ok(git(&[
            "commit-tree",
            tree.trim(),
            "-p",
            &self.parent,
            "-m",
            "DevSpace review snapshot",
        ])?
        .trim()
        .to_owned())
    }
}

pub(super) fn initialize(c: &Config, w: &Workspace) -> Value {
    match Review::open(c, w) {
        Ok(_) => json!({"initialized":true}),
        Err(e) => json!({"initialized":false,"diagnostic":e.to_string()}),
    }
}

pub(super) fn changes(c: &Config, w: &Workspace, a: &Value) -> Result<Value> {
    let review = Review::open(c, w)?;
    let from_open = a["since"] == "workspace_open";
    let base = if from_open { OPEN } else { BASELINE };
    let current = review.snapshot()?;
    let patch = review.git(&["diff", "--binary", "--no-color", base, &current])?;
    let stat = review.git(&["diff", "--numstat", "-z", base, &current])?;
    let raw = review.git(&["diff", "--raw", "--no-abbrev", "-z", base, &current])?;
    let files = parse_diff(&stat, &raw)?;
    let count = files.len();
    let sum = |key: &str| files.iter().filter_map(|f| f[key].as_u64()).sum::<u64>();
    let (added, removed) = (sum("additions"), sum("removals"));
    let result = if count == 0 {
        format!(
            "No changes since {}.",
            if from_open {
                "workspace open"
            } else {
                "last shown changes"
            }
        )
    } else {
        format!(
            "Changed {count} {} (+{added} -{removed}).",
            if count == 1 { "file" } else { "files" }
        )
    };
    if a["markReviewed"] != false {
        review.git(&["update-ref", BASELINE, &current])?;
    }
    Ok(response(
        &result,
        json!({"result":result,"summary":{"files":count,"additions":added,"removals":removed},"files":files,"patch":patch}),
    ))
}

fn parse_diff(stat: &str, raw: &str) -> Result<Vec<Value>> {
    let mut changes = HashMap::new();
    let mut fields = raw.split_terminator('\0');
    while let Some(header) = fields.next() {
        let parts: Vec<_> = header.split(' ').collect();
        ensure!(parts.len() == 5, "Invalid raw diff");
        let kind = match parts[4].as_bytes().first() {
            Some(b'R') => {
                fields.next();
                if parts[2] == parts[3] {
                    "rename-pure"
                } else {
                    "rename-changed"
                }
            }
            Some(b'C') => {
                fields.next();
                "new"
            }
            Some(b'A') => "new",
            Some(b'D') => "deleted",
            _ => "change",
        };
        changes.insert(fields.next().context("Missing diff path")?, kind);
    }
    let mut files = vec![];
    let mut fields = stat.split_terminator('\0');
    while let Some(header) = fields.next() {
        let mut parts = header.splitn(3, '\t');
        let mut number = || {
            parts
                .next()
                .and_then(|n| n.parse::<u64>().ok())
                .unwrap_or_default()
        };
        let (additions, removals) = (number(), number());
        let mut path = parts.next().context("Invalid numstat")?;
        let mut file = json!({"additions":additions,"removals":removals});
        if path.is_empty() {
            let old = fields.next().context("Missing rename source")?;
            path = fields.next().context("Missing rename target")?;
            if changes
                .get(path)
                .is_some_and(|kind| kind.starts_with("rename"))
            {
                file["previousPath"] = json!(old);
            }
        }
        file["type"] = json!(changes.get(path).unwrap_or(&"change"));
        file["path"] = json!(path);
        files.push(file);
    }
    Ok(files)
}
