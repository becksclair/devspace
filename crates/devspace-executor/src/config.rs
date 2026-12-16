use crate::{digest, field};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Component, Path, PathBuf},
};

#[derive(Deserialize)]
struct Policy {
    path: String,
    #[serde(default)]
    aliases: Vec<String>,
    access: String,
}

pub(crate) struct Root {
    pub id: String,
    pub logical: Vec<PathBuf>,
    pub canonical: PathBuf,
    pub writable: bool,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Shell {
    pub path: String,
    pub mode: String,
    pub environment: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Terminals {
    pub backend: String,
    pub runtime_dir: PathBuf,
    pub max_per_workspace: usize,
    pub max_total: usize,
    pub idle_ttl_seconds: i64,
    pub use_user_systemd: bool,
}
impl Default for Terminals {
    fn default() -> Self {
        Self {
            backend: "tmux".into(),
            runtime_dir: PathBuf::new(),
            max_per_workspace: 4,
            max_total: 12,
            idle_ttl_seconds: 28800,
            use_user_systemd: true,
        }
    }
}

pub struct Config {
    pub(crate) state: PathBuf,
    pub(crate) trees: PathBuf,
    pub(crate) roots: Vec<Root>,
    pub(crate) shell: Shell,
    pub(crate) terminals: Terminals,
    pub(crate) secrets: BTreeSet<String>,
    pub agent_dir: PathBuf,
    pub global_instructions_file: PathBuf,
    pub skill_paths: Vec<PathBuf>,
    pub auto_load_skills: Vec<String>,
    pub skills_enabled: bool,
    pub maintenance_interval_seconds: u64,
    pub checkout_idle_ttl_seconds: i64,
    pub isolated_idle_ttl_seconds: i64,
    pub closed_session_ttl_seconds: i64,
}

fn csv(key: &str) -> Vec<String> {
    env::var(key)
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

pub(crate) fn expand(path: &str) -> PathBuf {
    if path == "~" || path.starts_with("~/") || path.starts_with("~\\") {
        return env::home_dir()
            .expect("home directory required")
            .join(path.get(2..).unwrap_or("").trim_start_matches('/'));
    }
    path.into()
}

pub(crate) fn clean(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            _ => out.push(part),
        }
    }
    out
}

fn absolute(s: &str) -> Result<PathBuf> {
    ensure!(!s.trim().is_empty(), "Missing configuration path");
    Ok(clean(&env::current_dir()?.join(expand(s.trim()))))
}

// Resolve dangling links too. The target of a future write may be outside
// the last existing ancestor even though canonicalize reports NotFound.
pub(crate) fn target(path: &Path) -> Result<PathBuf> {
    let mut path = path.to_owned();
    for _ in 0..=40 {
        if let Ok(p) = path.canonicalize() {
            return Ok(p);
        }
        let mut current = PathBuf::new();
        let mut components = path.components();
        while let Some(part) = components.next() {
            current.push(part);
            match current.symlink_metadata() {
                Ok(meta) if meta.is_symlink() => {
                    let link = fs::read_link(&current)?;
                    current.pop();
                    path = clean(&current.join(link).join(components.as_path()));
                    break;
                }
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    current.extend(components);
                    return Ok(current);
                }
                Err(e) => return Err(e.into()),
            }
        }
    }
    bail!("Path cannot be resolved (too many symbolic links)")
}

fn valid_variable(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .enumerate()
            .all(|(i, b)| b.is_ascii_alphabetic() || b == b'_' || (i > 0 && b.is_ascii_digit()))
}

/// The TypeScript role parser accepts positive integers as JSON numbers or strings.
pub fn positive_integer(value: &Value) -> Result<u64> {
    let n = match value {
        Value::String(s) => s.trim().parse::<f64>()?,
        _ => value.as_f64().context("Expected an integer")?,
    };
    ensure!(
        n.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&n),
        "Expected a positive safe integer"
    );
    Ok(n as u64)
}

#[test]
fn positive_limits() {
    for v in [
        serde_json::json!("12"),
        serde_json::json!(" 12.0 "),
        serde_json::json!(12),
    ] {
        assert_eq!(positive_integer(&v).unwrap(), 12);
    }
    for v in ["0", "-1", "1.5", "", "NaN", "inf", "1e30"] {
        assert!(positive_integer(&Value::from(v)).is_err());
    }
}

impl Config {
    pub fn from_machine(machine: &Value, secret_names: &[String]) -> Result<Self> {
        let state = absolute(field(machine, "stateDir"))?;
        let trees = absolute(field(machine, "worktreeRoot"))?;
        let (a, b) = (target(&state)?, target(&trees)?);
        ensure!(
            !a.starts_with(&b) && !b.starts_with(&a),
            "stateDir and worktreeRoot must not overlap"
        );
        let policies: Vec<Policy> = match (machine.get("roots"), machine.get("allowedRoots")) {
            (Some(p), None) => serde_json::from_value(p.clone())?,
            (None, Some(p)) => serde_json::from_value::<Vec<String>>(p.clone())?
                .into_iter()
                .map(|path| Policy {
                    path,
                    aliases: vec![],
                    access: "read-write".into(),
                })
                .collect(),
            _ => bail!("Configure exactly one of roots and allowedRoots"),
        };
        ensure!(!policies.is_empty(), "At least one root policy is required");
        let mut roots = vec![];
        let mut seen = BTreeSet::new();
        let mut physical = BTreeSet::new();
        for policy in policies {
            ensure!(
                matches!(policy.access.as_str(), "read-only" | "read-write"),
                "Invalid root access"
            );
            let path = absolute(&policy.path)?;
            let canonical = path.canonicalize()?;
            ensure!(
                canonical.is_dir() && physical.insert(canonical.clone()),
                "Invalid or duplicate root"
            );
            let id = format!(
                "root_{}",
                &digest(format!(
                    "{}\0{}\0{}",
                    path.display(),
                    canonical.display(),
                    policy.access
                ))[..16]
            );
            let mut logical = vec![path];
            for alias in policy.aliases {
                logical.push(absolute(&alias)?);
            }
            for item in &logical {
                ensure!(
                    seen.insert(item.clone()) && item.canonicalize()? == canonical,
                    "Duplicate or invalid root alias"
                );
            }
            roots.push(Root {
                id,
                logical,
                canonical,
                writable: policy.access == "read-write",
            });
        }
        let mut shell: Shell = machine
            .get("shell")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default();
        if shell.mode.is_empty() {
            shell.mode = "service".into();
        }
        if shell.path.is_empty() {
            shell.path = "/bin/bash".into();
        } else {
            shell.path = absolute(&shell.path)?.display().to_string();
        }
        ensure!(
            matches!(shell.mode.as_str(), "service" | "login"),
            "Invalid shell mode"
        );
        let mut secrets: BTreeSet<_> = csv("DEVSPACE_INFRA_SECRET_NAMES")
            .into_iter()
            .chain(secret_names.iter().cloned())
            .collect();
        secrets.insert("DEVSPACE_OAUTH_OWNER_TOKEN".into());
        if let Some(name) = machine["nodeTokenEnv"].as_str() {
            secrets.insert(name.trim().to_owned());
        }
        ensure!(
            secrets.iter().all(|s| valid_variable(s))
                && shell
                    .environment
                    .iter()
                    .all(|(k, v)| valid_variable(k) && !v.contains('\0')),
            "Invalid environment configuration"
        );
        let mut terminals: Terminals = machine
            .get("terminals")
            .cloned()
            .map(|mut raw| -> Result<Terminals> {
                for key in ["maxPerWorkspace", "maxTotal", "idleTtlSeconds"] {
                    if let Some(value) = raw.get_mut(key) {
                        *value = Value::from(
                            positive_integer(value)
                                .with_context(|| format!("Invalid terminals.{key}"))?,
                        );
                    }
                }
                Ok(serde_json::from_value(raw)?)
            })
            .transpose()?
            .unwrap_or_default();
        ensure!(
            terminals.backend == "tmux",
            "Invalid terminal configuration"
        );
        terminals.runtime_dir = if terminals.runtime_dir.as_os_str().is_empty() {
            state.join("terminal-runtime")
        } else {
            absolute(&terminals.runtime_dir.to_string_lossy())?
        };
        let env_path =
            |key, default: &str| absolute(&env::var(key).unwrap_or_else(|_| default.into()));
        // Nodes have no connection-time gateway instructions.
        let node = machine["role"] == "node" || machine.get("nodeTokenEnv").is_some();
        let mut skill_paths = if node {
            vec![]
        } else {
            csv("DEVSPACE_SKILL_PATHS")
                .iter()
                .map(|p| absolute(p))
                .collect::<Result<Vec<_>>>()?
        };
        skill_paths
            .push(env_path("DEVSPACE_SKY_CUA_PROJECT_ROOT", "~/projects/sky-cua")?.join("skills"));
        Ok(Self {
            state,
            trees,
            roots,
            shell,
            terminals,
            secrets,
            agent_dir: env_path("DEVSPACE_AGENT_DIR", "~/.codex")?,
            global_instructions_file: env_path(
                "DEVSPACE_GLOBAL_INSTRUCTIONS_FILE",
                "~/.devspace/AGENTS.md",
            )?,
            skill_paths,
            auto_load_skills: if node {
                vec![]
            } else {
                csv("DEVSPACE_AUTOLOAD_SKILLS")
            },
            skills_enabled: node
                || !matches!(
                    env::var("DEVSPACE_SKILLS").as_deref(),
                    Ok("0" | "false" | "off")
                ),
            maintenance_interval_seconds: 3600,
            checkout_idle_ttl_seconds: 30 * 86400,
            isolated_idle_ttl_seconds: 7 * 86400,
            closed_session_ttl_seconds: 7 * 86400,
        })
    }

    pub(crate) fn policy(&self, path: &Path, write: bool) -> Result<&Root> {
        let policy = self
            .roots
            .iter()
            .filter(|r| path.starts_with(&r.canonical))
            .max_by_key(|r| r.canonical.components().count());
        policy.filter(|r| !write || r.writable).with_context(|| {
            format!(
                "Canonical target is outside permitted {} roots: {}",
                if write { "write" } else { "read" },
                path.display()
            )
        })
    }

    pub(crate) fn authorize(&self, path: &Path, write: bool) -> Result<(PathBuf, &Root)> {
        ensure!(
            self.roots
                .iter()
                .any(|r| r.logical.iter().any(|p| path.starts_with(p))),
            "Path is outside configured logical roots: {}",
            path.display()
        );
        let canonical = target(path)?;
        let policy = self.policy(&canonical, write)?;
        Ok((canonical, policy))
    }
}
