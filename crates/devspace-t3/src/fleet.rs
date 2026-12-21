//! One tool surface over several machines, reached through T3 Code's own environment links.
//!
//! The local T3 forwards any tool call that names an `environmentId` to that linked environment.
//! This module decides which environment owns a call. It names only the machines listed in
//! `t3.environments`, so a linked machine that is not listed is never contacted.
use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as BASE64};
use futures_util::future::join_all;
use std::collections::BTreeMap;
use std::future::Future;
use tokio::time::timeout;
use url::Url;

/// T3's own default weight, in its load balancing settings.
const DEFAULT_WEIGHT: u32 = 50;
/// The app that T3's thread links open.
const HOSTED_APP: &str = "https://app.t3.codes";
/// What T3 escapes in such a link.
const ESCAPED: &percent_encoding::AsciiSet =
    &percent_encoding::NON_ALPHANUMERIC.remove(b'-').remove(b'_');
/// How long a linked machine may take to answer its part of a combined read.
const ANSWER: Duration = Duration::from_secs(8);
/// How long placement waits for a machine's load, as T3's client does.
const LOAD: Duration = Duration::from_secs(5);
/// Names of placements kept for retries, up to three for each launch. T3 forgets its request IDs with
/// DevSpace's session.
const MAX_PLACEMENTS: usize = 3000;

/// One entry of `t3.environments`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Environment {
    pub id: String,
    pub label: Option<String>,
    pub weight: u32,
    /// Set when threads may be moved away from the machine.
    pub session: Option<Access>,
}

/// Where a linked machine's T3 answers its own app, and the session issued there for DevSpace.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Access {
    pub url: String,
    pub token_file: std::path::PathBuf,
}

pub(super) fn environments(raw: &Value) -> anyhow::Result<Vec<Environment>> {
    let invalid = |at: &str, expected: &str| {
        anyhow::anyhow!("Invalid t3.environments{at} in config.json: expected {expected}")
    };
    if raw.is_null() {
        return Ok(vec![]);
    }

    raw.as_object()
        .ok_or_else(|| invalid("", "an object keyed by T3 environment ID"))?
        .iter()
        .map(|(id, entry)| {
            let at = format!(".{id}");
            let fields = entry
                .as_object()
                .filter(|_| uuid::Uuid::parse_str(id).is_ok())
                .ok_or_else(|| invalid(&at, "a T3 environment ID with an object"))?;
            if let Some(key) = fields
                .keys()
                .find(|key| !matches!(key.as_str(), "label" | "weight" | "session"))
            {
                return Err(invalid(
                    &format!("{at}.{key}"),
                    "only label, weight and session",
                ));
            }
            let label = match fields.get("label") {
                None => None,
                Some(label) => Some(
                    string(label)
                        .ok_or_else(|| invalid(&format!("{at}.label"), "a non-empty string"))?
                        .trim()
                        .to_owned(),
                ),
            };
            let weight = match fields.get("weight") {
                None => DEFAULT_WEIGHT,
                Some(weight) => weight
                    .as_u64()
                    .filter(|weight| *weight <= 100)
                    .ok_or_else(|| invalid(&format!("{at}.weight"), "an integer from 0 to 100"))?
                    as u32,
            };
            let session = match fields.get("session") {
                None => None,
                Some(session) => Some(access(session).ok_or_else(|| {
                    invalid(
                        &format!("{at}.session"),
                        "only an http(s) url and an absolute tokenFile",
                    )
                })?),
            };

            Ok(Environment {
                id: id.to_lowercase(),
                label,
                weight,
                session,
            })
        })
        .collect()
}

fn access(raw: &Value) -> Option<Access> {
    let token_file = auth::expand_home(string(&raw["tokenFile"])?.trim());

    (raw.as_object()?.len() == 2 && token_file.is_absolute()).then_some(Access {
        url: auth::origin(&raw["url"])?,
        token_file,
    })
}

/// The environment and thread that a T3 thread link names, bare or as a Markdown link.
pub fn thread_link(text: &str) -> Option<(String, String)> {
    let text = text.trim();
    let href = text
        .strip_prefix('[')
        .and_then(|text| text.strip_suffix(')')?.rsplit_once("]("))
        .map_or(text, |(_, href)| href);
    let href = href
        .strip_prefix('<')
        .and_then(|href| href.strip_suffix('>'))
        .unwrap_or(href);
    // T3 writes these IDs as they are, percent signs included.
    if let Some(path) = href.strip_prefix("t3-thread://v2/") {
        return path
            .split_once('/')
            .filter(|(environment, thread)| !environment.is_empty() && !thread.is_empty())
            .map(|(environment, thread)| (environment.to_lowercase(), thread.to_owned()));
    }

    let url = Url::parse(href)
        .ok()
        .filter(|url| url.scheme() == "https")?;
    let segments: Vec<_> = url.path_segments()?.collect();
    let ["threads", environment, thread] = segments[..] else {
        return None;
    };
    let decode = |segment: &str| {
        percent_encoding::percent_decode_str(segment)
            .decode_utf8()
            .ok()
            .map(|text| text.into_owned())
            .filter(|text| !text.is_empty())
    };

    Some((decode(environment)?.to_lowercase(), decode(thread)?))
}

/// The link T3's "Copy thread" gives, which opens from anywhere.
pub(super) fn hosted_link(environment: &str, thread: &str) -> String {
    let escape = |id: &str| percent_encoding::utf8_percent_encode(id, ESCAPED).to_string();

    format!(
        "{HOSTED_APP}/threads/{}/{}",
        escape(environment),
        escape(thread)
    )
}

/// Gives every `link` in an answer its hosted form. A linked machine takes the local T3 for an app
/// that shows `t3-thread://` links, so it writes those.
fn host_links(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(host_links),
        Value::Object(fields) => {
            for (name, field) in fields {
                let linked = (name == "link")
                    .then(|| thread_link(field.as_str()?))
                    .flatten();
                match linked {
                    Some((environment, thread)) => {
                        *field = json!(hosted_link(&environment, &thread));
                    }
                    None => host_links(field),
                }
            }
        }
        _ => {}
    }
}

/// A T3 Code this bridge may use, with what is known only there.
#[derive(Default)]
pub(super) struct Host {
    /// Set for a linked machine. `None` is the T3 Code on this one.
    entry: Option<Environment>,
    /// The ID and label the machine last gave for itself.
    seen: Mutex<Option<(String, String)>>,
    pub projects: Mutex<projects::Projects>,
    pub loading_projects: AsyncMutex<()>,
}

impl Host {
    pub fn linked(entry: Environment) -> Self {
        Self {
            entry: Some(entry),
            ..Self::default()
        }
    }

    pub fn is_local(&self) -> bool {
        self.entry.is_none()
    }

    /// What `environmentId` to send. Omitted for this machine.
    pub fn target(&self) -> Option<&str> {
        self.entry.as_ref().map(|entry| entry.id.as_str())
    }

    /// `None` for this machine. Inside, what `t3.environments` gives for moving threads away.
    pub fn access(&self) -> Option<Option<&Access>> {
        self.entry.as_ref().map(|entry| entry.session.as_ref())
    }

    pub fn id(&self) -> Option<String> {
        self.target()
            .map(str::to_owned)
            .or_else(|| self.seen.lock().unwrap().as_ref().map(|(id, _)| id.clone()))
    }

    pub fn name(&self) -> String {
        let seen = self.seen.lock().unwrap();
        if let Some((_, label)) = &*seen {
            return label.clone();
        }

        self.entry.as_ref().map_or_else(
            || "this machine".into(),
            |entry| entry.label.clone().unwrap_or_else(|| entry.id.clone()),
        )
    }

    fn answers_to(&self, name: &str) -> bool {
        let configured = self.entry.as_ref().and_then(|entry| entry.label.as_deref());

        self.id().is_some_and(|id| id.eq_ignore_ascii_case(name))
            || self.name().eq_ignore_ascii_case(name)
            || configured.is_some_and(|label| label.eq_ignore_ascii_case(name))
    }

    /// Says which machine a result came from. Does nothing without `t3.environments`, when this
    /// machine's identity is never read.
    pub fn stamp(&self, row: &mut Value) {
        if !self.is_local() {
            host_links(row);
        }
        if let Some(id) = self.id() {
            row["environmentId"] = json!(id);
            row["machine"] = json!(self.name());
        }
    }

    pub fn unavailable(&self, failure: &Failure) -> Value {
        let text = reason(failure);
        let mut row = json!({"status": link_status(&text), "error": text});
        self.stamp(&mut row);
        row
    }
}

/// What an inbox check reads on which machines.
pub(super) struct Scope<'a> {
    pub hosts: Vec<&'a Host>,
    /// Each host's projects. `None` is all of them.
    pub targets: Vec<(&'a Host, Vec<Option<String>>)>,
    pub failed: Vec<(&'a Host, Failure)>,
    /// The projects whose events belong in the answer.
    pub projects: Option<Vec<String>>,
    /// Whether a machine that did not answer may have a copy that is not known, or the project
    /// itself, so something of it was not read.
    pub unresolved: bool,
}

/// The caller's project on every machine that has it, by host.
pub(super) struct Directory<'a> {
    rows: Vec<(&'a Host, Vec<Value>)>,
    failed: Vec<(&'a Host, Failure)>,
}

impl<'a> Directory<'a> {
    /// The machine that owns the project first, then each machine with a copy of it.
    pub fn members(&self, project: &str) -> Result<Vec<(&'a Host, String)>> {
        let row = |rows: &[Value]| rows.iter().find(|row| row["id"] == project).cloned();
        let mut owners = self
            .rows
            .iter()
            .filter_map(|(host, rows)| Some((*host, row(rows)?)));
        let Some((owner, found)) = owners.next() else {
            let unread = self.failed.iter().map(|(host, _)| host.name());
            return Err(Failure::Message(match unread.collect::<Vec<_>>() {
                unread if unread.is_empty() => format!(
                    "Project {project} is not on any machine in t3.environments. Find it with t3_project_list."
                ),
                unread => format!(
                    "Project {project} was not found on the machines that answered, and {} did not answer.",
                    unread.join(", ")
                ),
            }));
        };
        // A bare ID has always meant this machine, so only linked machines can be in doubt.
        if !owner.is_local()
            && let Some((other, _)) = owners.next()
        {
            return Err(Failure::Message(format!(
                "Project {project} is on both {} and {}. Pass environmentId to choose one.",
                owner.name(),
                other.name()
            )));
        }

        let mut members = vec![(owner, project.to_owned())];
        if let Some(key) = projects::shared_key(&found) {
            let copies = self.copies(&key);
            members.extend(copies.filter(|(host, _)| !std::ptr::eq(*host, owner)));
        }

        Ok(members)
    }

    /// The project with this shared key on each machine that answered. An archived one takes no
    /// part, as in T3's own project picker.
    fn copies(&self, key: &str) -> impl Iterator<Item = (&'a Host, String)> {
        self.rows.iter().filter_map(move |(host, rows)| {
            let copy = rows.iter().find(|row| {
                row["archivedAt"].is_null() && projects::shared_key(row).as_deref() == Some(key)
            })?;

            Some((*host, copy["id"].as_str()?.to_owned()))
        })
    }

    /// What a machine that did not answer is known to have under this ID: its copies on the others.
    fn remembered(&self, project: &str) -> Option<Vec<(&'a Host, String)>> {
        self.failed.iter().find_map(|(host, _)| {
            let projects = host.projects.lock().unwrap();
            if !projects.has(project) {
                return None;
            }

            Some(
                projects
                    .key(project)
                    .map_or(vec![], |key| self.copies(&key).collect()),
            )
        })
    }

    /// [`Self::members`], or the copies that answered when the project's own machine did not.
    fn reachable(&self, project: &str) -> Result<Vec<(&'a Host, String)>> {
        self.members(project).or_else(|failure| {
            self.remembered(project)
                .filter(|copies| !copies.is_empty())
                .ok_or(failure)
        })
    }

    /// The project's shared key, also when its own machine did not answer.
    fn key(&self, project: &str) -> Option<String> {
        let rows = self.rows.iter().flat_map(|(_, rows)| rows);
        let failed = self.failed.iter();

        rows.filter(|row| row["id"] == project)
            .find_map(projects::shared_key)
            .or_else(|| {
                failed
                    .map(|(host, _)| host.projects.lock().unwrap().key(project))
                    .find_map(|key| key)
            })
    }

    /// The copies that machines which did not answer are known to have.
    fn away(&self, project: &str) -> Vec<String> {
        let Some(key) = self.key(project) else {
            return vec![];
        };

        self.failed
            .iter()
            .flat_map(|(host, _)| host.projects.lock().unwrap().with_key(&key))
            .collect()
    }

    /// The project's copy on `target`, whichever machine's ID the caller used.
    pub fn on(&self, project: &str, target: &'a Host) -> Result<(&'a Host, String)> {
        if let Some((_, failure)) = self
            .failed
            .iter()
            .find(|(host, _)| std::ptr::eq(*host, target))
        {
            return Err(Failure::Message(format!(
                "{} did not answer, so nothing was started there: {}",
                target.name(),
                reason(failure)
            )));
        }
        let here = self.rows.iter().any(|(host, rows)| {
            std::ptr::eq(*host, target) && rows.iter().any(|r| r["id"] == project)
        });
        if here {
            return Ok((target, project.to_owned()));
        }

        self.members(project)?
            .into_iter()
            .find(|(host, _)| std::ptr::eq(*host, target))
            .ok_or_else(|| {
                Failure::Message(format!(
                    "Project {project} has no copy on {}. Clone it there with t3_project_clone and t3_project_create, with environmentId.",
                    target.name()
                ))
            })
    }

    pub fn unavailable(&self) -> Vec<Value> {
        self.failed
            .iter()
            .map(|(host, failure)| host.unavailable(failure))
            .collect()
    }
}

/// Where an automatic launch went, so that a retry of it cannot start a second thread elsewhere.
/// No failure clears an entry: a bridge retry can hide that an earlier attempt did start the thread.
///
/// Each is kept by caller, request ID and every name the project had: the caller's ID, the chosen
/// copy's, and the repository. T3 may not know a repository at the time of the retry.
#[derive(Default)]
pub(super) struct Placements(HashMap<(String, String, String), (Instant, String, String)>);

impl Placements {
    fn find(&self, principal: &str, request: &str, names: &[String]) -> Option<(String, String)> {
        names.iter().find_map(|name| {
            let key = (principal.to_owned(), request.to_owned(), name.clone());
            let (_, id, project) = self.0.get(&key)?;

            Some((id.clone(), project.clone()))
        })
    }

    /// Keeps the first choice for a request.
    fn keep(
        &mut self,
        principal: &str,
        request: &str,
        mut names: Vec<String>,
        chosen: (String, String),
    ) -> (String, String) {
        if let Some(earlier) = self.find(principal, request, &names) {
            return earlier;
        }
        let (id, project) = chosen;
        names.push(project.clone());
        let now = Instant::now();
        for name in names {
            let key = (principal.to_owned(), request.to_owned(), name);
            self.0.insert(key, (now, id.clone(), project.clone()));
        }
        while self.0.len() > MAX_PLACEMENTS
            && let Some(oldest) = self.0.values().map(|kept| kept.0).min()
        {
            self.0.retain(|_, kept| kept.0 != oldest);
        }

        (id, project)
    }
}

impl Bridge {
    /// Whether the bridge uses `t3.environments`.
    pub(super) fn has_fleet(&self) -> bool {
        !self.0.linked.is_empty()
    }

    /// The linked machines this bridge may use.
    pub fn linked_environments(&self) -> Vec<String> {
        self.0
            .linked
            .iter()
            .filter_map(|host| host.target().map(str::to_owned))
            .collect()
    }

    /// A linked machine's threads updated after `since_ms`, newest first.
    ///
    /// # Errors
    ///
    /// Returns the machine's own answer when it cannot be read.
    pub async fn linked_threads(
        &self,
        environment: &str,
        since_ms: i64,
    ) -> anyhow::Result<Vec<Value>> {
        let call = Call {
            bridge: self,
            label: "t3_thread_list",
            cancel: self.0.shutdown.child_token(),
            host: &self.0.local,
        };
        let read = async {
            let machines = call.machines().await?;
            let Some(host) = machines
                .iter()
                .find(|host| host.target() == Some(environment))
            else {
                return Ok(vec![]);
            };
            let mut rows = call.at(host).threads_since(since_ms).await?;
            let listed = |host: &Host| host.projects.lock().unwrap().listed;
            if !rows.is_empty() || !listed(&self.0.local) || !listed(host) {
                // Subscriptions match a project by its copies, so both sides must be known, for
                // this machine's activity too.
                let mut directory = call.directory(&machines).await?;
                let unread = |(failed, _): &(&Host, Failure)| std::ptr::eq(*failed, *host);
                if let Some(index) = directory.failed.iter().position(unread) {
                    return Err(directory.failed.swap_remove(index).1);
                }
            }
            rows.iter_mut().for_each(|row| host.stamp(row));

            Ok(rows)
        };

        read.await
            .map_err(|failure: Failure| anyhow::anyhow!(reason(&failure)))
    }

    /// A linked thread's latest runs, as `recentRuns`, and the questions it waits on. Null when the
    /// machine no longer has the thread.
    ///
    /// # Errors
    ///
    /// Returns the machine's own answer when the thread cannot be read.
    pub async fn linked_thread(&self, environment: &str, thread: &str) -> anyhow::Result<Value> {
        let Some(host) = self
            .0
            .linked
            .iter()
            .find(|host| host.target() == Some(environment))
        else {
            return Ok(Value::Null);
        };
        let call = Call {
            bridge: self,
            label: "t3_thread_read",
            cancel: self.0.shutdown.child_token(),
            host,
        };
        let args = json!({
            "threadId":thread,"view":"activity","limit":1,"runLimit":5,"maxCharsPerItem":1
        });

        match call.answered(call.data("t3_thread_read", args)).await {
            Ok(data) => Ok(json!({
                "recentRuns": data["recentRuns"],
                "pendingQuestionRequestIds": data["thread"]["pendingQuestionRequestIds"],
            })),
            Err(Failure::Tool(answer)) if not_found(&answer) => Ok(Value::Null),
            Err(failure) => Err(anyhow::anyhow!(reason(&failure))),
        }
    }

    pub fn same_project(&self, left: &str, right: &str) -> bool {
        let hosts: Vec<_> = std::iter::once(&self.0.local)
            .chain(&self.0.linked)
            .collect();

        self.has_fleet() && same_project(&hosts, left, right)
    }
}

/// Whether two project IDs are copies of one shared project on different machines, as far as the
/// last listings showed. A `left` that may be on a machine not listed yet counts as a copy, because
/// a wake too many is better than a missed one.
fn same_project(hosts: &[&Host], left: &str, right: &str) -> bool {
    let projects = || hosts.iter().map(|host| host.projects.lock().unwrap());
    if !projects().any(|seen| seen.has(left)) && projects().any(|seen| !seen.listed) {
        return true;
    }
    let find = |id: &str| {
        projects()
            .enumerate()
            .find_map(|(host, seen)| Some((host, seen.key(id)?)))
    };

    find(left)
        .zip(find(right))
        .is_some_and(|((host, key), (other_host, other_key))| {
            host != other_host && key == other_key
        })
}

impl<'a> Call<'a> {
    pub(super) fn at(&self, host: &'a Host) -> Call<'a> {
        Call {
            bridge: self.bridge,
            label: self.label,
            cancel: self.cancel.clone(),
            host,
        }
    }

    /// Reads the host's identity and load.
    async fn identify(&self) -> Result<Value> {
        let data = self.data("t3_environment_read", json!({})).await?;
        let (Some(id), Some(label)) = (string(&data["environmentId"]), string(&data["label"]))
        else {
            return Err("T3 Code did not say which machine it runs on.".into());
        };
        if self
            .host
            .target()
            .is_some_and(|target| !target.eq_ignore_ascii_case(id))
        {
            return Err(Failure::Message(format!(
                "Environment {} answered as {id}.",
                self.host.name()
            )));
        }
        *self.host.seen.lock().unwrap() = Some((id.to_lowercase(), label.to_owned()));

        Ok(data)
    }

    /// Learns the host's name once. Without an answer it keeps the configured one.
    async fn introduce(&self) {
        let known = self.host.seen.lock().unwrap().is_some();
        if !known {
            let _ = timeout(ANSWER, self.identify()).await;
        }
    }

    /// This machine first, then the linked machines in `t3.environments`.
    pub(super) async fn machines(&self) -> Result<Vec<&'a Host>> {
        let inner = &self.bridge.0;
        let known = inner.local.seen.lock().unwrap().is_some();
        if !known {
            self.at(&inner.local).identify().await?;
        }
        let local = inner.local.id();

        Ok(std::iter::once(&inner.local)
            .chain(inner.linked.iter().filter(|host| host.id() != local))
            .collect())
    }

    fn weight(&self, host: &Host) -> u32 {
        let id = host.id();

        self.bridge
            .0
            .linked
            .iter()
            .find(|entry| entry.id() == id)
            .and_then(|entry| entry.entry.as_ref())
            .map_or(DEFAULT_WEIGHT, |entry| entry.weight)
    }

    /// Runs `work` on every host at once. This machine's failure fails the whole read. A linked
    /// machine's is returned beside the answers.
    pub(super) async fn each<X, T, F: Future<Output = Result<T>>>(
        &self,
        hosts: Vec<(&'a Host, X)>,
        work: impl Fn(Call<'a>, X) -> F,
    ) -> Result<(Vec<(&'a Host, T)>, Vec<(&'a Host, Failure)>)> {
        let tasks = hosts.into_iter().map(|(host, input)| {
            let task = work(self.at(host), input);
            let here = self.at(host);

            async move {
                if host.is_local() {
                    return (host, task.await);
                }
                let read = async {
                    let answer = task.await?;
                    here.introduce().await;

                    Ok(answer)
                };

                (
                    host,
                    timeout(ANSWER, read)
                        .await
                        .unwrap_or_else(|_| Err(late(ANSWER))),
                )
            }
        });

        let mut answers = vec![];
        let mut failed = vec![];
        for (host, result) in join_all(tasks).await {
            match result {
                Ok(answer) => answers.push((host, answer)),
                Err(failure) if host.is_local() || self.cancel.is_cancelled() => {
                    return Err(failure);
                }
                Err(failure) => failed.push((host, failure)),
            }
        }

        Ok((answers, failed))
    }

    /// Skips what a linked machine does not answer in time, like a tool error of its own.
    pub(super) async fn answered<T>(&self, work: impl Future<Output = Result<T>>) -> Result<T> {
        if self.host.is_local() {
            return work.await;
        }

        timeout(ANSWER, work)
            .await
            .unwrap_or(Err(Failure::Tool(Value::Null)))
    }

    /// What an inbox check reads.
    pub(super) async fn inbox_scope(&self, projects: Option<&[String]>) -> Result<Scope<'a>> {
        let ids = |ids: &[String]| ids.iter().cloned().map(Some).collect();
        if !self.bridge.has_fleet() {
            return Ok(Scope {
                hosts: vec![self.host],
                targets: vec![(self.host, projects.map_or(vec![None], ids))],
                failed: vec![],
                projects: projects.map(<[_]>::to_vec),
                unresolved: false,
            });
        }
        let hosts = self.machines().await?;
        let Some(projects) = projects else {
            return Ok(Scope {
                targets: hosts.iter().map(|host| (*host, vec![None])).collect(),
                hosts,
                failed: vec![],
                projects: None,
                unresolved: false,
            });
        };

        let directory = self.directory(&hosts).await?;
        let mut targets: Vec<_> = hosts.iter().map(|host| (*host, vec![])).collect();
        let mut all = projects.to_vec();
        let unlisted = |host: &Host| !host.projects.lock().unwrap().listed;
        let mut unresolved = directory.failed.iter().any(|(host, _)| unlisted(host));
        for project in projects {
            let members = match directory.members(project) {
                Ok(members) => members,
                Err(failure) if directory.failed.is_empty() => return Err(failure),
                // It may be on a machine that did not answer, which the result names.
                Err(_) => directory.remembered(project).unwrap_or_else(|| {
                    unresolved = true;
                    vec![]
                }),
            };
            for (owner, id) in members {
                let (_, ids) = targets
                    .iter_mut()
                    .find(|(host, _)| std::ptr::eq(*host, owner))
                    .expect("members are on these hosts");
                if !ids.contains(&Some(id.clone())) {
                    ids.push(Some(id.clone()));
                }
                all.push(id);
            }
            all.extend(directory.away(project));
        }
        targets.retain(|(_, ids)| !ids.is_empty());

        Ok(Scope {
            hosts,
            targets,
            failed: directory.failed,
            projects: Some(all),
            unresolved,
        })
    }

    pub(super) async fn directory(&self, machines: &[&'a Host]) -> Result<Directory<'a>> {
        let hosts = machines.iter().map(|host| (*host, ())).collect();
        let (rows, failed) = self
            .each(hosts, |call, ()| async move { call.known_projects().await })
            .await?;

        Ok(Directory { rows, failed })
    }

    fn pick(&self, machines: &[&'a Host], name: &str) -> Result<&'a Host> {
        let mut matches = machines.iter().filter(|host| host.answers_to(name.trim()));
        match (matches.next(), matches.next()) {
            (Some(host), None) => Ok(host),
            (Some(_), Some(_)) => Err(Failure::Message(format!(
                "More than one machine is called {name}. Pass its environmentId."
            ))),
            (None, _) => {
                let names: Vec<_> = machines
                    .iter()
                    .map(|host| format!("{} ({})", host.name(), host.id().unwrap_or_default()))
                    .collect();

                Err(Failure::Message(format!(
                    "{name} is not a machine in t3.environments, so nothing was sent. These are: {}.",
                    names.join(", ")
                )))
            }
        }
    }

    /// [`Call::pick`], also by a name that a machine has not given yet.
    pub(super) async fn named(&self, machines: &[&'a Host], name: &str) -> Result<&'a Host> {
        if !machines.iter().any(|host| host.answers_to(name.trim())) {
            let calls: Vec<_> = machines.iter().map(|host| self.at(host)).collect();
            join_all(calls.iter().map(Call::introduce)).await;
        }

        self.pick(machines, name)
    }

    /// Replaces thread links by their IDs. Returns the machine they and `environmentId` name.
    async fn destination(
        &self,
        args: &mut Value,
        machines: &[&'a Host],
    ) -> Result<Option<&'a Host>> {
        let mut target = match &args["environmentId"] {
            Value::Null => None,
            value => {
                let name = string(value).ok_or("environmentId must be a non-empty string.")?;

                Some(self.named(machines, name).await?)
            }
        };
        remove(args, &["environmentId"]);

        for field in ["threadId", "targetThreadId"] {
            let Some(text) = args[field].as_str().filter(|text| text.contains("://")) else {
                continue;
            };
            let (environment, thread) = thread_link(text).ok_or_else(|| {
                Failure::Message(format!("{field} is not a T3 thread link: {text}"))
            })?;
            let host = self.pick(machines, &environment)?;
            if target.is_some_and(|target| !std::ptr::eq(target, host)) {
                return Err(Failure::Message(format!(
                    "{field} links to {}, which is not the machine the call names.",
                    host.name()
                )));
            }
            target = Some(host);
            args[field] = json!(thread);
        }

        Ok(target)
    }

    /// [`Call::run`] on the machine that owns the call.
    pub(super) async fn route_fleet(&self, mut args: Value, principal: &str) -> Result<Value> {
        let name = self.label;
        let machines = self.machines().await?;
        let target = self.destination(&mut args, &machines).await?;
        match name {
            INBOX if target.is_some() => {
                return Err(
                    "t3_inbox covers every machine. Narrow it with projectIds, or use t3_thread_list with environmentId.".into(),
                );
            }
            INBOX => return self.read_inbox(args, principal).await,
            "t3_environment_links" => return self.machine_status(&machines).await,
            "t3_thread_launch" => return self.launch(args, principal, &machines, target).await,
            MOVE => return self.move_thread(args, &machines, target).await,
            "t3_project_list" | "t3_thread_list" | "t3_thread_search" | "list_scheduled_tasks" => {
                return self.combined(args, principal, &machines, target).await;
            }
            _ => {}
        }
        if specs::CLIENT_REQUEST_ID_TOOLS.contains(&name) {
            ensure_request_id(&mut args);
        }

        if let Some(project) = string(&args["projectId"]).map(str::to_owned) {
            let directory = self.directory(&machines).await?;
            let (host, id) = match target {
                Some(target) => directory.on(&project, target)?,
                None => directory.members(&project)?.swap_remove(0),
            };
            args["projectId"] = json!(id);

            return self.at(host).finish(args, principal).await;
        }
        if let Some(target) = target {
            return self.at(target).finish(args, principal).await;
        }

        // A bare ID means this machine first. T3 refuses an ID it does not have before acting.
        match self.at(machines[0]).finish(args.clone(), principal).await {
            Err(Failure::Tool(answer)) if not_found(&answer) && machines.len() > 1 => {
                let host = self.locate(&args, &machines[1..], answer).await?;

                self.at(host).finish(args, principal).await
            }
            result => result,
        }
    }

    async fn finish(&self, args: Value, principal: &str) -> Result<Value> {
        let result = self.run(args, principal).await?;
        let mut data = record(&result);
        if data.as_object().is_none_or(|data| data.is_empty()) {
            return Ok(result);
        }
        self.introduce().await;
        self.host.stamp(&mut data);

        Ok(output(data))
    }

    /// The one linked machine that has the thread or task a bare ID names.
    pub(super) async fn locate(
        &self,
        args: &Value,
        hosts: &[&'a Host],
        answer: Value,
    ) -> Result<&'a Host> {
        let task = string(&args["scheduledTaskId"]).or_else(|| string(&args["taskId"]));
        let (tool, query, id) = if let Some(id) = string(&args["threadId"]) {
            let query = json!({"threadId":id,"limit":1,"maxCharsPerItem":1});
            ("t3_thread_read", query, id)
        } else if let Some(id) = task {
            ("list_scheduled_tasks", json!({"scheduledTaskId":id}), id)
        } else {
            return Err(Failure::Tool(answer));
        };
        let probes = hosts.iter().map(|host| (*host, query.clone())).collect();
        let (found, failed) = self
            .each(
                probes,
                |call, query| async move { call.data(tool, query).await },
            )
            .await?;
        let owners: Vec<_> = found
            .into_iter()
            .filter(|(_, data)| {
                data["tasks"]
                    .as_array()
                    .is_none_or(|tasks| !tasks.is_empty())
            })
            .map(|(host, _)| host)
            .collect();
        let unread: Vec<_> = failed
            .iter()
            .filter(|(_, failure)| !matches!(failure, Failure::Tool(answer) if not_found(answer)))
            .map(|(host, _)| host.name())
            .collect();

        match (&owners[..], &unread[..]) {
            ([owner], []) => Ok(owner),
            ([], []) => Err(Failure::Tool(answer)),
            (owners, unread) => {
                let found: Vec<_> = owners.iter().map(|host| host.name()).collect();
                let mut text = format!("{id} is not on this machine, so nothing was sent.");
                if !found.is_empty() {
                    text.push_str(&format!(" It was found on {}.", found.join(" and ")));
                }
                if !unread.is_empty() {
                    text.push_str(&format!(" {} did not answer.", unread.join(", ")));
                }
                text.push_str(" Pass environmentId to choose a machine.");

                Err(Failure::Message(text))
            }
        }
    }

    /// Runs a listing on each machine and merges the pages.
    async fn combined(
        &self,
        mut args: Value,
        principal: &str,
        machines: &[&'a Host],
        target: Option<&'a Host>,
    ) -> Result<Value> {
        let mut failed = vec![];
        let mut scope: Vec<(&'a Host, Option<String>)> = match string(&args["projectId"]) {
            Some(project) => {
                let directory = self.directory(machines).await?;
                let members = match target {
                    Some(target) => vec![directory.on(project, target)?],
                    None => {
                        failed = directory.unavailable();
                        directory.reachable(project)?
                    }
                };
                members
                    .into_iter()
                    .map(|(host, id)| (host, Some(id)))
                    .collect()
            }
            None => match target {
                Some(target) => vec![(target, None)],
                None => machines.iter().map(|host| (*host, None)).collect(),
            },
        };

        let mut places = Places::parse(&args["cursor"], &scope)?;
        scope.retain(|(host, _)| places.next.contains_key(&host.id().unwrap_or_default()));
        remove(&mut args, &["cursor"]);
        let (field, order, default) = match self.label {
            "t3_thread_list" => ("threads", Order::Newest, 10),
            "t3_thread_search" => ("matches", Order::Alternate, 8),
            "t3_project_list" => ("projects", Order::Machine, 50),
            _ => ("tasks", Order::Machine, u64::MAX),
        };
        let limit = args["limit"].as_u64().unwrap_or(default);
        let hosts = scope
            .into_iter()
            .map(|(host, project)| {
                let mut args = args.clone();
                if let Some(project) = project {
                    args["projectId"] = json!(project);
                }
                let mut position = places.next[&host.id().unwrap_or_default()];
                if position.offset > 0 {
                    args["cursor"] = json!(position.offset);
                }
                if self.label == "t3_thread_list" {
                    args["limit"] = json!(*position.limit.get_or_insert(limit));
                }
                (host, (args, position))
            })
            .collect();
        let (pages, unread) = self
            .each(hosts, |call, (args, position)| async move {
                let data = record(&call.run(args, principal).await?);
                let page = ListingPage::from_data(&data, field, position);
                if page.next.is_some_and(|next| next <= position.offset) {
                    return Err("T3 Code returned a list cursor that did not advance.".into());
                }
                Ok(page)
            })
            .await?;
        // An explicit machine was asked for by name, so its failure is the answer.
        if let (Some(_), Some((host, failure))) = (target, unread.first()) {
            return Err(Failure::Message(format!(
                "{}: {}",
                host.name(),
                reason(failure)
            )));
        }
        failed.extend(
            unread
                .iter()
                .map(|(host, failure)| host.unavailable(failure)),
        );

        let lists = pages
            .iter()
            .map(|(host, page)| {
                let stamped = page.rows.iter().cloned().map(|mut row| {
                    host.stamp(&mut row);
                    row
                });
                stamped.collect()
            })
            .collect();
        let more_on_host: Vec<_> = pages.iter().map(|(_, page)| page.next.is_some()).collect();
        let (rows, taken) = merge(
            lists,
            usize::try_from(limit).unwrap_or(usize::MAX),
            order,
            &more_on_host,
        );
        let mut more = false;
        let mut total = places.finished;
        for ((host, page), taken) in pages.iter().zip(taken) {
            let id = host.id().unwrap_or_default();
            total += page.total;
            if let Some(position) = page.resume(taken) {
                places.next.insert(id, position);
                more = true;
            } else {
                places.next.remove(&id);
                places.finished += page.total;
            }
        }

        let mut out = json!({});
        out[field] = Value::Array(rows);
        if matches!(self.label, "t3_thread_list" | "t3_project_list") {
            // A machine that did not answer keeps its place for the next page.
            out["nextCursor"] = json!(more.then(|| places.to_string()));
        }
        if self.label == "t3_thread_list" {
            out["total"] = json!(total);
        }
        partial(&mut out, failed);

        Ok(output(out))
    }

    async fn machine_status(&self, machines: &[&'a Host]) -> Result<Value> {
        let hosts = machines.iter().map(|host| (*host, ())).collect();
        let (read, failed) = self
            .each(hosts, |call, ()| async move { call.identify().await })
            .await?;
        let row = |host: &Host, data: &Value| {
            let mut row = pick(data, &["serverVersion", "platform"]);
            host.stamp(&mut row);
            row["label"] = json!(host.name());
            row["status"] = json!("reachable");
            row["weight"] = json!(self.weight(host));
            row["load"] = data["machine"].clone();
            row
        };
        let mut links: Vec<_> = read[1..]
            .iter()
            .map(|(host, data)| row(host, data))
            .collect();
        links.extend(failed.iter().map(|(host, failure)| {
            let mut row = host.unavailable(failure);
            row["label"] = json!(host.name());
            row["weight"] = json!(self.weight(host));
            row
        }));
        let mut out = row(read[0].0, &read[0].1);
        out["links"] = json!(links);

        Ok(output(out))
    }

    async fn launch(
        &self,
        mut args: Value,
        principal: &str,
        machines: &[&'a Host],
        target: Option<&'a Host>,
    ) -> Result<Value> {
        ensure_request_id(&mut args);
        let project = string(&args["projectId"]).map(str::to_owned);
        let (Some(project), None) = (&project, target) else {
            let (host, mode) = match target {
                Some(target) => (target, "pinned"),
                None => (machines[0], "local"),
            };
            if let Some(project) = project {
                let (_, id) = self.directory(machines).await?.on(&project, host)?;
                args["projectId"] = json!(id);
            }

            return self
                .start(host, args, principal, json!({"mode":mode}))
                .await;
        };
        let directory = self.directory(machines).await?;

        let request = args["clientRequestId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let names: Vec<_> = std::iter::once(project.clone())
            .chain(directory.key(project))
            .collect();
        let placements = || self.bridge.0.placements.lock().unwrap();
        let earlier = placements().find(principal, &request, &names);
        // A retry needs only the machine it went to.
        let bound = machine_bound(&args);
        let members = match (&earlier, bound) {
            (Some(_), _) => vec![],
            (None, Some(_)) => directory.members(project)?,
            (None, None) => directory.reachable(project)?,
        };
        let mut placement = if earlier.is_some() {
            json!({"mode":"retry"})
        } else if members.len() == 1 {
            json!({"mode":"only"})
        } else if let Some(field) = bound {
            json!({"mode":"project", "reason":format!("{field} exists only on the project's own machine")})
        } else {
            json!({"mode":"automatic"})
        };
        partial(&mut placement, directory.unavailable());

        let chosen = match earlier {
            Some(earlier) => earlier,
            None => {
                let (host, project) = if placement["mode"] == "automatic" {
                    let (best, candidates) = self.choose(&members, &args).await;
                    placement["candidates"] = candidates.clone();
                    best.ok_or_else(|| {
                        Failure::Message(format!(
                            "No machine can take this now, so nothing was started. Pass environmentId to choose one anyway. {candidates}"
                        ))
                    })?
                } else {
                    members[0].clone()
                };
                let id = host.id().unwrap_or_default();

                placements().keep(principal, &request, names, (id, project))
            }
        };
        let (id, project) = chosen;
        let host = self.pick(machines, &id)?;
        args["projectId"] = json!(project);

        self.start(host, args, principal, placement).await
    }

    async fn start(
        &self,
        host: &'a Host,
        args: Value,
        principal: &str,
        placement: Value,
    ) -> Result<Value> {
        let retry = pick(&args, &["clientRequestId", "projectId"]);
        match self.at(host).finish(args, principal).await {
            Ok(result) => {
                let mut data = record(&result);
                data["placement"] = placement;

                Ok(output(data))
            }
            Err(failure) => {
                let mut sent_to = retry;
                host.stamp(&mut sent_to);

                Err(Failure::Message(format!(
                    "{} Sent to {sent_to}. If the thread may have started, look for it there, or repeat the call with exactly these values. A new clientRequestId can start a second thread.",
                    reason(&failure)
                )))
            }
        }
    }

    /// T3's client picks the machine for a shared project this way: see its `load-balancing.ts`.
    async fn choose(
        &self,
        members: &[(&'a Host, String)],
        args: &Value,
    ) -> (Option<(&'a Host, String)>, Value) {
        let provider = string(&args["modelSelection"]["instanceId"]);
        let reads = members.iter().map(|(host, _)| {
            let call = self.at(host);
            let weight = self.weight(host);
            async move {
                if weight == 0 {
                    return Err("its weight is 0".to_owned());
                }
                let read = async {
                    let identity = call.identify();
                    let Some(provider) = provider else {
                        return Ok((identity.await?, None));
                    };
                    let catalog = call.data("orchestrator_capabilities", json!({}));
                    let (identity, catalog) = tokio::try_join!(identity, catalog)?;
                    let ready = records(&catalog["providers"]).any(|row| {
                        row["providerInstanceId"] == provider
                            && row["constraints"].as_array().is_none_or(Vec::is_empty)
                    });

                    Ok((
                        identity,
                        (!ready).then(|| format!("{provider} cannot run there")),
                    ))
                };
                match timeout(LOAD, read)
                    .await
                    .unwrap_or_else(|_| Err(late(LOAD)))
                {
                    Err(failure) => Err(reason(&failure)),
                    Ok((_, Some(refusal))) => Err(refusal),
                    Ok((data, None)) => score(&data["machine"], weight),
                }
            }
        });

        let mut best: Option<(usize, f64)> = None;
        let mut candidates = vec![];
        for (index, result) in join_all(reads).await.into_iter().enumerate() {
            let mut row = match result {
                Err(skipped) => json!({"skipped":skipped}),
                Ok(score) => {
                    if best.is_none_or(|(_, top)| score > top) {
                        best = Some((index, score));
                    }
                    json!({"score":(score * 10.).round() / 10.})
                }
            };
            members[index].0.stamp(&mut row);
            candidates.push(row);
        }

        (
            best.map(|(index, _)| members[index].clone()),
            json!(candidates),
        )
    }
}

/// Free capacity of a machine, scaled by its weight.
fn score(load: &Value, weight: u32) -> std::result::Result<f64, String> {
    let number = |key: &str| load[key].as_f64();
    let (Some(cores), Some(used), Some(free), Some(total)) = (
        number("cpuCount").filter(|cores| *cores > 0.),
        number("cpuUsedPercent"),
        number("memoryAvailableGb"),
        number("memoryTotalGb").filter(|total| *total > 0.),
    ) else {
        return Err("its load is unknown".into());
    };
    if used >= 95. {
        return Err(format!("its CPU is {used}% used"));
    }
    if free / total <= 0.05 {
        return Err(format!("it has {free} GB of memory left"));
    }

    Ok(f64::from(weight) * cores * (1. - used / 100.) * (free / total))
}

/// A launch argument that means something only on one machine.
fn machine_bound(args: &Value) -> Option<&'static str> {
    let listed = |value: &Value| value.as_array().is_some_and(|items| !items.is_empty());
    let workspace = &args["workspaceStrategy"];
    if listed(&args["attachments"]) {
        Some("attachments")
    } else if workspace["worktreePath"].is_string() {
        Some("worktreePath")
    } else if listed(&workspace["repositories"]) {
        Some("repositories")
    } else {
        None
    }
}

fn ensure_request_id(args: &mut Value) {
    if string(&args["clientRequestId"]).is_none() {
        args["clientRequestId"] = json!(uuid::Uuid::new_v4().to_string());
    }
}

#[derive(Clone, Copy, Default)]
struct Position {
    offset: u64,
    skip: usize,
    limit: Option<u64>,
}

impl Position {
    fn at(offset: u64) -> Self {
        Self {
            offset,
            ..Self::default()
        }
    }

    fn decode(value: Value) -> Option<Self> {
        if let Some(offset) = value.as_u64() {
            return Some(Self::at(offset));
        }

        let (offset, skip, limit) = serde_json::from_value::<(u64, usize, u64)>(value).ok()?;
        (skip > 0 && (skip as u64) < limit).then_some(Self {
            offset,
            skip,
            limit: Some(limit),
        })
    }

    fn encode(self) -> Value {
        match self.limit {
            Some(limit) if self.skip > 0 => json!([self.offset, self.skip, limit]),
            _ => json!(self.offset),
        }
    }
}

struct ListingPage {
    start: Position,
    rows: Vec<Value>,
    next: Option<u64>,
    total: u64,
}

impl ListingPage {
    fn from_data(data: &Value, field: &str, start: Position) -> Self {
        Self {
            start,
            rows: records(&data[field]).skip(start.skip).cloned().collect(),
            next: data["nextCursor"].as_u64(),
            total: data["total"].as_u64().unwrap_or_default(),
        }
    }

    fn resume(&self, taken: usize) -> Option<Position> {
        if taken == self.rows.len() {
            return self.next.map(Position::at);
        }

        // A T3 thread-list cursor counts candidates, not materialized rows. Replay a partially
        // consumed page with the original limit and skip its consumed prefix.
        Some(if self.start.limit.is_some() {
            Position {
                skip: self.start.skip + taken,
                ..self.start
            }
        } else {
            Position::at(self.start.offset.saturating_add(taken as u64))
        })
    }
}

/// Where a combined listing continues.
struct Places {
    /// Each machine's place. A machine that is absent has no more.
    next: BTreeMap<String, Position>,
    /// How many rows the machines without more have in all.
    finished: u64,
}

impl Places {
    fn parse(cursor: &Value, scope: &[(&Host, Option<String>)]) -> Result<Self> {
        // A number is one machine's own T3 cursor. It cannot say where the others continue.
        let offset = if cursor.is_null() {
            Some(0)
        } else {
            cursor.as_u64()
        };
        if let Some(offset) = offset {
            if offset > 0 && scope.len() > 1 {
                return Err("A number is one machine's cursor. Pass that machine's environmentId, or the nextCursor of the previous page.".into());
            }
            let ids = scope.iter().filter_map(|(host, _)| host.id());

            return Ok(Self {
                next: ids.map(|id| (id, Position::at(offset))).collect(),
                finished: 0,
            });
        }

        cursor
            .as_str()
            .and_then(|text| BASE64.decode(text).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .and_then(|(next, finished): (BTreeMap<String, Value>, u64)| {
                let next = next
                    .into_iter()
                    .map(|(id, value)| Some((id, Position::decode(value)?)))
                    .collect::<Option<_>>()?;
                Some(Self { next, finished })
            })
            .ok_or_else(|| "cursor must be the nextCursor of the previous page.".into())
    }
}

impl std::fmt::Display for Places {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let next: BTreeMap<_, _> = self
            .next
            .iter()
            .map(|(id, place)| (id, place.encode()))
            .collect();
        f.write_str(&BASE64.encode(json!([next, self.finished]).to_string()))
    }
}

#[derive(Clone, Copy)]
enum Order {
    /// Latest `updatedAt` first.
    Newest,
    /// One of each machine in turn, for lists without a comparable rank.
    Alternate,
    /// One machine after the other.
    Machine,
}

/// Takes up to `limit` rows off the front of the lists. Each list keeps its own order, so its part
/// of the page is a prefix. Returns how long each prefix is.
fn merge(
    lists: Vec<Vec<Value>>,
    limit: usize,
    order: Order,
    more_on_host: &[bool],
) -> (Vec<Value>, Vec<usize>) {
    let mut taken = vec![0; lists.len()];
    let mut rows = vec![];
    while rows.len() < limit {
        // The next unread row can be newer than another machine's head.
        if matches!(order, Order::Newest)
            && lists
                .iter()
                .enumerate()
                .any(|(index, list)| more_on_host[index] && taken[index] == list.len())
        {
            break;
        }
        let heads = lists
            .iter()
            .enumerate()
            .filter_map(|(index, list)| Some((index, list.get(taken[index])?)));
        let next = heads.min_by_key(|(index, row)| match order {
            Order::Newest => -inbox::time(&row["updatedAt"]).unwrap_or(i64::MIN + 1),
            Order::Alternate => taken[*index] as i64,
            Order::Machine => 0,
        });
        let Some((index, row)) = next else {
            break;
        };
        rows.push(row.clone());
        taken[index] += 1;
    }

    (rows, taken)
}

/// Says that the answer leaves out machines, and which.
pub(super) fn partial(out: &mut Value, unavailable: Vec<Value>) {
    if !unavailable.is_empty() {
        out["partial"] = json!(true);
        out["unavailable"] = Value::Array(unavailable);
    }
}

fn late(limit: Duration) -> Failure {
    Failure::Message(format!(
        "It did not answer within {} seconds.",
        limit.as_secs()
    ))
}

/// A failure's text. T3 wraps its own in JSON.
pub(super) fn reason(failure: &Failure) -> String {
    let answer = match failure {
        Failure::Message(text) => return text.clone(),
        Failure::Tool(answer) => answer,
    };
    let text: String = records(&answer["content"])
        .filter_map(|block| block["text"].as_str())
        .collect();

    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|value| value["message"].as_str().map(str::to_owned))
        .unwrap_or(text)
}

/// Whether the machine does not have the thread, project or task. A missing item, run or request
/// means that it has the thread.
pub(super) fn not_found(answer: &Value) -> bool {
    static GONE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)\b(?:thread|task)_not_found\b|\b(?:thread|project|scheduled task)(?: \S+)? was not found\b",
        )
        .unwrap()
    });

    records(&answer["content"])
        .filter_map(|block| block["text"].as_str())
        .any(|text| GONE.is_match(text))
}

/// T3 gives a link's state only in words, in `PeerLinks.ts` and `PeerMcpClient.ts`.
fn link_status(text: &str) -> &'static str {
    let says = |phrases: &[&str]| phrases.iter().any(|phrase| text.contains(phrase));
    if says(&["is not linked to", "lost its credential"]) {
        "not_linked"
    } else if says(&["expired", "no longer accepts this link"]) {
        "expired"
    } else if says(&["turned off"]) {
        "disabled"
    } else if says(&["runs a T3 Code version", "did not match this version"]) {
        "incompatible"
    } else if says(&[
        "did not answer",
        "dropped before",
        "did not start",
        "answered HTTP",
    ]) {
        "unreachable"
    } else {
        "error"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "b78d0fa1-5f91-4561-8341-7d47a94559d5";

    #[test]
    fn environments_are_listed_by_id() {
        let parsed = environments(&json!({ID: {"label":" Build box ","weight":0}})).unwrap();
        assert_eq!(parsed[0].label.as_deref(), Some("Build box"));
        assert_eq!(parsed[0].weight, 0);
        assert_eq!(environments(&json!({ID: {}})).unwrap()[0].weight, 50);
        assert!(environments(&Value::Null).unwrap().is_empty());

        let session = json!({"url":"http://127.0.0.1:3775/app", "tokenFile":"~/token"});
        let parsed = environments(&json!({ID: {"session":session}})).unwrap();
        let access = parsed[0].session.as_ref().unwrap();
        assert_eq!(access.url, "http://127.0.0.1:3775");
        assert!(access.token_file.is_absolute() && access.token_file.ends_with("token"));

        for invalid in [
            json!([ID]),
            json!({"asgard": {}}),
            json!({ID: true}),
            json!({ID: {"weight":101}}),
            json!({ID: {"session":{"url":"http://127.0.0.1:3775"}}}),
            json!({ID: {"session":{"url":"ftp://host", "tokenFile":"/token"}}}),
            json!({ID: {"session":{"url":"http://host", "tokenFile":"token"}}}),
            json!({ID: {"session":{"url":"http://host", "tokenFile":"/token", "token":"x"}}}),
            json!({ID: {"weight":1.5}}),
            json!({ID: {"label":" "}}),
            json!({ID: {"url":"https://example.invalid"}}),
        ] {
            assert!(environments(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn links_name_a_machine_and_a_thread() {
        let thread = "1d748018-51ee-40a5-8261-ba4f47112d6e";
        for link in [
            format!("https://app.t3.codes/threads/{ID}/{thread}"),
            format!(" https://app.t3.codes/threads/{ID}/{thread}?view=activity#end"),
            format!("t3-thread://v2/{ID}/{thread}"),
            format!("[A \\[b\\](c) title](t3-thread://v2/{ID}/{thread})"),
            format!("<t3-thread://v2/{ID}/{thread}>"),
            format!("[Title](<t3-thread://v2/{ID}/{thread}>)"),
        ] {
            assert_eq!(
                thread_link(&link),
                Some((ID.into(), thread.into())),
                "{link}"
            );
        }
        let encoded = format!("https://app.t3.codes/threads/{ID}/mcp%3Alaunch%3Aa%2Eb");
        assert_eq!(thread_link(&encoded).unwrap().1, "mcp:launch:a.b");
        assert_eq!(hosted_link(ID, "mcp:launch:a.b"), encoded);

        // T3 writes these IDs unescaped, and its delegated threads have escapes in them.
        let delegated = "thread:delegated-task:command%3Amcp%3A1";
        let native = format!("[Review](t3-thread://v2/{ID}/{delegated})");
        assert_eq!(thread_link(&native).unwrap().1, delegated);
        let mut row = json!({"thread":{"link":native},"items":[{"text":native}]});
        host_links(&mut row);
        assert_eq!(
            thread_link(row["thread"]["link"].as_str().unwrap())
                .unwrap()
                .1,
            delegated
        );
        assert!(
            row["thread"]["link"]
                .as_str()
                .unwrap()
                .starts_with(HOSTED_APP)
        );
        assert_eq!(row["items"][0]["text"], native);
        for other in [
            thread,
            "mcp:launch:1",
            "https://app.t3.codes/threads/one",
            "t3-thread://v1/one",
            "t3-thread://v2/one",
            "t3-thread://v2/one/",
            "http://app.t3.codes/threads/a/b",
        ] {
            assert_eq!(thread_link(other), None, "{other}");
        }
    }

    #[test]
    fn the_score_matches_t3s_client() {
        let load = |used: Value, free: f64| json!({"cpuCount":10,"cpuUsedPercent":used,"memoryAvailableGb":free,"memoryTotalGb":100});
        assert_eq!(score(&load(json!(50), 50.), 50), Ok(125.));
        assert_eq!(score(&load(json!(50), 50.), 100), Ok(250.));
        assert!(score(&load(json!(95), 50.), 50).is_err());
        assert!(score(&load(json!(10), 5.), 50).is_err());
        assert!(score(&load(Value::Null, 50.), 50).is_err());
        assert!(score(&Value::Null, 50).is_err());
    }

    #[test]
    fn a_merged_page_takes_a_prefix_of_each_machines_list() {
        let at = |second: u32| json!({"updatedAt":format!("2026-12-16T10:00:{second:02}Z")});
        let lists = vec![vec![at(50), at(10)], vec![at(40), at(30), at(20)]];
        let (rows, taken) = merge(lists.clone(), 4, Order::Newest, &[false, false]);
        assert_eq!(rows, [at(50), at(40), at(30), at(20)]);
        assert_eq!(taken, [1, 3]);
        assert_eq!(
            merge(lists.clone(), 3, Order::Alternate, &[false, false]).1,
            [2, 1]
        );
        assert_eq!(merge(lists, 3, Order::Machine, &[false, false]).1, [2, 1]);
    }

    #[test]
    fn only_a_missing_owner_is_looked_for_elsewhere() {
        let answer = |text: &str| json!({"content":[{"type":"text","text":text}]});
        for text in [
            r#"{"code":"thread_not_found","message":"Thread a:b is no longer available."}"#,
            "Thread mcp:launch:1 was not found. Thread ids belong to one environment.",
            r#"{"code":"invalid_request","message":"The project was not found."}"#,
            r#"{"code":"invalid_request","message":"The scheduled task was not found."}"#,
        ] {
            assert!(not_found(&answer(text)), "{text}");
        }
        for text in [
            r#"{"code":"not_found","message":"Item 1 was not found in thread 2."}"#,
            r#"{"code":"not_found","message":"Pending request 1 was not found."}"#,
            "Run 1 was not found.",
        ] {
            assert!(!not_found(&answer(text)), "{text}");
        }
    }

    #[test]
    fn a_project_not_listed_yet_may_be_a_copy() {
        let row = |id: &str, repository: &str| json!({"id":id,"title":id,"repositoryIdentity":{"canonicalKey":repository}});
        let (desk, server) = (Host::default(), Host::default());
        let hosts = [&desk, &server];
        let list = |host: &Host, rows: &[Value]| {
            let mut projects = host.projects.lock().unwrap();
            rows.iter().for_each(|row| projects.remember(row));
            projects.listed = true;
        };
        assert!(same_project(&hosts, "copy", "here"));

        list(
            &desk,
            &[
                row("here", "github.com/a/b"),
                row("other", "github.com/a/c"),
            ],
        );
        assert!(same_project(&hosts, "copy", "here"));
        assert!(!same_project(&hosts, "other", "here"));

        list(&server, &[row("copy", "github.com/a/b")]);
        assert!(same_project(&hosts, "copy", "here"));
        assert!(!same_project(&hosts, "copy", "other"));
        assert!(!same_project(&hosts, "gone", "here"));
    }

    #[test]
    fn a_request_keeps_its_first_placement() {
        let mut placements = Placements::default();
        let names = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect();
        let to = |id: &str, project: &str| (id.to_owned(), project.to_owned());
        let first = to("server", "copy");
        placements.keep("caller", "request", names(&["here", "repo"]), first.clone());
        for name in ["here", "repo", "copy"] {
            let again = placements.keep("caller", "request", names(&[name]), to("desk", "here"));
            assert_eq!(again, first, "{name}");
        }
        assert_eq!(placements.find("other", "request", &names(&["here"])), None);
        assert_eq!(placements.find("caller", "other", &names(&["here"])), None);

        for index in 0..MAX_PLACEMENTS {
            placements.keep("caller", &index.to_string(), vec![], first.clone());
        }
        assert!(placements.0.len() <= MAX_PLACEMENTS);
        assert_eq!(
            placements.find("caller", "request", &names(&["here"])),
            None
        );
    }
}
