use crate::{Config, Core, config::expand, field, workspace::Workspace};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
};

const NAMES: [&str; 4] = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const SKIP: [&str; 19] = [
    ".git",
    ".hg",
    ".svn",
    ".devspace",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".cache",
    "out",
    "target",
    "vendor",
    "third_party",
    "chromium_src",
    ".repo",
    "__pycache__",
    ".venv",
    "venv",
];

fn instructions(c: &Config, w: &Workspace) -> (Vec<Value>, Vec<Value>) {
    let mut loaded = vec![];
    let mut files = HashSet::new();
    let relative = |p: &Path| p.strip_prefix(&w.root).unwrap_or(p).to_path_buf();
    for path in
        std::iter::once(c.global_instructions_file.clone()).chain(NAMES.map(|n| w.root.join(n)))
    {
        let Ok(real) = path.canonicalize() else {
            continue;
        };
        let global = path == c.global_instructions_file;
        if (!global && !real.starts_with(&w.canonical)) || !real.is_file() {
            continue;
        }
        if let Ok(content) = fs::read_to_string(&real) {
            if files.insert(real) {
                loaded.push(json!({"path":relative(&path),"content":content}));
            }
            if !global || w.root.join(NAMES[0]) == path {
                break;
            }
        }
    }
    let home = env::home_dir().as_deref() == Some(&w.root);
    let agent = c.agent_dir.clone();
    let mut walk = ignore::WalkBuilder::new(&w.root);
    walk.standard_filters(false)
        .max_depth(home.then_some(5))
        .filter_entry(move |e| {
            if e.depth() == 0 || !e.file_type().is_some_and(|t| t.is_dir()) {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            !SKIP.contains(&name.as_ref())
                && e.path() != agent
                && !(home && matches!(name.as_ref(), "src" | ".gradle" | ".cargo" | ".rustup"))
        });
    let nested = std::sync::Mutex::new(Vec::new());
    walk.threads(4).build_parallel().run(|| {
        Box::new(|entry| {
            let Ok(entry) = entry else {
                return ignore::WalkState::Continue;
            };
            if entry.file_type().is_some_and(|t| t.is_file())
                && NAMES.contains(&entry.file_name().to_string_lossy().as_ref())
                && let Ok(path) = entry.path().canonicalize()
                && path.starts_with(&w.canonical)
                && !files.contains(&path)
            {
                nested.lock().unwrap().push(relative(entry.path()));
            }
            ignore::WalkState::Continue
        })
    });
    let mut nested = nested.into_inner().unwrap();
    nested.sort();
    (
        loaded,
        nested.into_iter().map(|p| json!({"path":p})).collect(),
    )
}

#[derive(Default)]
pub(super) struct Skills {
    docs: Vec<(PathBuf, Value)>,
    diagnostics: Vec<Value>,
    active: HashSet<PathBuf>,
    explicit_only: HashSet<PathBuf>,
}

fn prompt_path(path: &Path) -> PathBuf {
    if let Some(home) = env::home_dir()
        && let Ok(p) = path.strip_prefix(home)
    {
        Path::new("~").join(p)
    } else {
        path.into()
    }
}

/// Documents in server instruction order. Project skills are workspace-local.
pub fn autoload_skills(config: &Config) -> Vec<(String, String, String)> {
    if config.auto_load_skills.is_empty() || !config.skills_enabled {
        return Vec::new();
    }
    let skills = Skills::scan(config, None);
    config
        .auto_load_skills
        .iter()
        .filter_map(|name| {
            let (p, doc) = skills
                .docs
                .iter()
                .find(|(_, d)| d["name"] == name.as_str())?;
            let text = fs::read_to_string(p).ok()?;
            (text.len() <= 65536).then(|| (name.clone(), field(doc, "path").to_owned(), text))
        })
        .collect()
}

impl Skills {
    pub fn discover(c: &Config, w: &Workspace) -> Self {
        Self::scan(c, Some(w))
    }

    fn scan(c: &Config, workspace: Option<&Workspace>) -> Self {
        let mut skills = Self::default();
        if !c.skills_enabled {
            return skills;
        }
        let mut seen = HashSet::new();
        let mut names = HashSet::new();
        let project = workspace.map(|w| w.root.join(".pi/skills"));
        for base in std::iter::once(c.agent_dir.join("skills"))
            .chain(project.clone())
            .chain(c.skill_paths.iter().cloned())
        {
            if !base.exists() {
                if c.skill_paths.contains(&base) {
                    skills.diagnostics.push(
                        json!({"type":"warning","path":base,"message":"skill path does not exist"}),
                    );
                }
                continue;
            }
            let mut walk = ignore::WalkBuilder::new(&base);
            walk.follow_links(true)
                .sort_by_file_path(|a, b| a.cmp(b))
                .add_custom_ignore_filename(".fdignore")
                .filter_entry(|e| {
                    e.depth() == 0
                        || !e.file_type().is_some_and(|t| t.is_dir())
                        || (e.file_name() != "node_modules"
                            && !e
                                .path()
                                .parent()
                                .is_some_and(|p| p.join("SKILL.md").is_file()))
                });
            for entry in walk.build().flatten() {
                let p = entry.path();
                if !(entry.file_name() == "SKILL.md"
                    || entry.depth() <= 1 && p.extension().is_some_and(|x| x == "md"))
                {
                    continue;
                }
                let Ok(real) = p.canonicalize() else {
                    continue;
                };
                if Some(&base) == project.as_ref()
                    && workspace.is_some_and(|w| !real.starts_with(&w.canonical))
                    || !real.is_file()
                    || !seen.insert(real.clone())
                {
                    continue;
                }
                if workspace.is_none() && !real.metadata().is_ok_and(|m| m.len() <= 65536) {
                    continue;
                }
                let Ok(content) = fs::read_to_string(&real) else {
                    continue;
                };
                let content = content.replace("\r\n", "\n");
                let Some((header, _)) = content
                    .strip_prefix("---\n")
                    .and_then(|s| s.split_once("\n---"))
                else {
                    continue;
                };
                let Ok(meta) = serde_yaml_ng::from_str::<Value>(header) else {
                    skills.diagnostics.push(
                        json!({"type":"warning","path":p,"message":"Invalid skill frontmatter"}),
                    );
                    continue;
                };
                let description = field(&meta, "description");
                if description.trim().is_empty() {
                    if entry.file_name() == "SKILL.md" {
                        skills.diagnostics.push(
                            json!({"type":"warning","path":p,"message":"Missing description"}),
                        );
                    }
                    continue;
                }
                let fallback = p
                    .parent()
                    .and_then(Path::file_name)
                    .and_then(|x| x.to_str())
                    .unwrap_or_default();
                let name = meta["name"]
                    .as_str()
                    .filter(|n| !n.is_empty())
                    .unwrap_or(fallback);
                if !names.insert(name.to_owned()) {
                    skills.diagnostics.push(json!({"type":"collision","path":p,"message":format!("Duplicate skill: {name}")}));
                    continue;
                }
                if meta["disable-model-invocation"] == true {
                    skills.explicit_only.insert(real);
                } else {
                    skills.docs.push((
                        real,
                        json!({"name":name,"description":description,"path":prompt_path(p)}),
                    ));
                }
            }
        }
        skills
    }

    pub fn external(&self, input: &str) -> Option<(PathBuf, Option<PathBuf>)> {
        let path = expand(input).canonicalize().ok()?;
        if self.explicit_only.contains(&path) || self.docs.iter().any(|(doc, _)| doc == &path) {
            let base = path.parent()?.to_owned();
            Some((path, Some(base)))
        } else if self.active.iter().any(|dir| path.starts_with(dir)) {
            Some((path, None))
        } else {
            None
        }
    }

    pub fn activate(&mut self, dir: PathBuf) {
        self.active.insert(dir);
    }
}

pub(super) fn populate(core: &Core, w: &Workspace, result: &mut Value, lines: &mut Vec<String>) {
    let c = &core.config;
    let (agents, nested) = instructions(c, w);
    for (files, label) in [
        (&agents, "Loaded instructions and skills"),
        (&nested, "Available nested instructions"),
    ] {
        if !files.is_empty() {
            lines.push(format!(
                "{label}: {}",
                files
                    .iter()
                    .map(|v| field(v, "path"))
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
    }
    result["agentsFiles"] = json!(agents);
    result["availableAgentsFiles"] = json!(nested);
    let mut cache = core.skills.lock().unwrap();
    let skills = cache
        .entry(w.id.clone())
        .or_insert_with(|| Skills::discover(c, w));
    let mut preloaded = vec![];
    if c.skills_enabled {
        for name in &c.auto_load_skills {
            if let Some((p, _)) = skills.docs.iter().find(|(_, v)| v["name"] == name.as_str()) {
                if p.metadata().is_ok_and(|m| m.is_file() && m.len() <= 65536) {
                    skills.active.insert(p.parent().unwrap().into());
                    preloaded.push(name.as_str());
                } else {
                    lines.push(format!("Autoload skill unreadable: {name}"));
                }
            } else {
                lines.push(format!("Autoload skill unavailable: {name}"));
            }
        }
    }
    let docs: Vec<_> = skills.docs.iter().map(|(_, v)| v).collect();
    if !docs.is_empty() {
        let names = docs
            .iter()
            .map(|v| {
                let name = field(v, "name");
                if preloaded.contains(&name) {
                    format!("{name} (autoloaded)")
                } else {
                    name.into()
                }
            })
            .collect::<Vec<_>>();
        lines.push(format!("Available skills: {}", names.join(", ")));
    }
    result["skills"] = json!(docs);
    result["skillDiagnostics"] = json!(skills.diagnostics);
    let mut instruction = String::from(
        "Use this workspaceId in all subsequent tool calls for this project. Do not call open_workspace again for the same folder unless the workspaceId stops working, you switch folders or modes, or the user asks. Follow loaded global and project instructions, and read relevant nested instruction files before working there.",
    );
    if !preloaded.is_empty() {
        instruction.push_str(&format!(" Autoloaded skills ({}) were provided in full in the DevSpace server instructions at connection: use that content directly and do not read their SKILL.md again unless it is missing from your context; their reference files are readable in this workspace. Read any other advertised SKILL.md before using that skill.",preloaded.join(", ")));
    } else if c.skills_enabled {
        instruction.push_str(" Read an advertised SKILL.md before using that skill.");
    }
    result["instruction"] = json!(instruction);
    lines.push(instruction);
}
