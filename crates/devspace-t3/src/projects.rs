use super::*;
use url::Url;

/// A repository's `host/path`, without credentials or a local path.
static KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9.-]+(?::[0-9]+)?(?:/[^\s/@:?#]+)+$").unwrap());

#[derive(Default)]
pub(super) struct Projects {
    titles: HashMap<String, String>,
    /// Each project's [`shared_key`], of those that have one.
    keys: HashMap<String, String>,
    revisions: HashMap<String, u64>,
    misses: HashMap<String, Instant>,
    /// Whether the host's whole list was read.
    pub listed: bool,
}

fn project_id(row: &Value) -> Option<&str> {
    row["id"].as_str().or_else(|| row["projectId"].as_str())
}

/// What makes projects on two machines the same one: T3 groups them by repository, by `origin` when
/// it has one. Folders inside one repository stay apart.
pub(super) fn shared_key(row: &Value) -> Option<String> {
    let identity = &row["repositoryIdentity"];
    let repository = string(&identity["origin"]["canonicalKey"])
        .or_else(|| string(&identity["canonicalKey"]))?
        .to_lowercase();
    let folder = string(&identity["rootPath"])
        .zip(string(&row["workspaceRoot"]))
        .and_then(|(root, folder)| Path::new(folder).strip_prefix(root).ok())
        .map(|inner| inner.to_string_lossy().replace('\\', "/"))
        .filter(|inner| !inner.is_empty());

    KEY.is_match(&repository).then(|| match folder {
        Some(folder) => format!("{repository}::{folder}"),
        None => repository,
    })
}

impl Projects {
    pub fn key(&self, id: &str) -> Option<String> {
        self.keys.get(id).cloned()
    }

    pub fn has(&self, id: &str) -> bool {
        self.titles.contains_key(id)
    }

    pub fn with_key(&self, key: &str) -> Vec<String> {
        let matches = self.keys.iter().filter(|(_, other)| *other == key);

        matches.map(|(id, _)| id.clone()).collect()
    }

    fn unknown(&mut self, rows: &[Value]) -> HashSet<String> {
        self.misses
            .retain(|_, t| t.elapsed() < Duration::from_secs(60));
        rows.iter()
            .filter_map(|row| row["projectId"].as_str())
            .filter(|id| !self.titles.contains_key(*id) && !self.misses.contains_key(*id))
            .map(str::to_owned)
            .collect()
    }

    pub fn remember(&mut self, row: &Value) {
        if let (Some(id), Some(title)) = (project_id(row), row["title"].as_str()) {
            self.titles.insert(id.into(), title.into());
            self.misses.remove(id);
            if let Some(key) = shared_key(row) {
                self.keys.insert(id.into(), key);
            }
            *self.revisions.entry(id.into()).or_default() += 1;
        }
    }
}

impl Call<'_> {
    pub(super) fn project_title(&self, row: &Value) -> Value {
        let projects = self.host.projects.lock().unwrap();
        json!(
            row["projectId"]
                .as_str()
                .and_then(|id| projects.titles.get(id))
        )
    }

    pub(super) async fn project(&self, args: Value) -> Result<Value> {
        let projects = &self.host.projects;
        let revision = args["projectId"]
            .as_str()
            .and_then(|id| projects.lock().unwrap().revisions.get(id).copied());
        let result = self.invoke(self.label, args).await?;
        let mut data = record(&result);
        let mut cache = projects.lock().unwrap();
        // An older read arriving after a rename must not roll back its cached title.
        if self.label != "t3_project_read"
            || revision == project_id(&data).and_then(|id| cache.revisions.get(id).copied())
        {
            cache.remember(&data);
        }
        drop(cache);
        if data["repositoryIdentity"].is_object() {
            scrub(&mut data["repositoryIdentity"]);
            Ok(output(data))
        } else {
            Ok(result)
        }
    }

    /// Every project of the host, as T3 gives them.
    pub(super) async fn known_projects(&self) -> Result<Vec<Value>> {
        let rows = self.project_rows(None).await?;
        let mut cache = self.host.projects.lock().unwrap();
        for row in &rows {
            cache.remember(row);
        }
        cache.listed = true;

        Ok(rows)
    }

    async fn project_rows(&self, find: Option<&str>) -> Result<Vec<Value>> {
        let mut rows = Vec::new();
        let mut args = json!({"limit":100});
        for _ in 0..20 {
            let data = self.data("t3_project_list", args.clone()).await?;
            for row in records(&data["projects"]) {
                if let Some(id) = find {
                    if row["id"] == id {
                        return Ok(vec![row.clone()]);
                    }
                } else {
                    rows.push(row.clone());
                }
            }
            if !data["nextCursor"].is_number() {
                break;
            }
            args["cursor"] = data["nextCursor"].clone();
        }
        Ok(rows)
    }

    pub(super) async fn ensure_titles(&self, rows: &[Value]) {
        let host = self.host;
        let mut unknown = host.projects.lock().unwrap().unknown(rows);
        if unknown.is_empty() {
            return;
        }
        let _load = tokio::select! {
            _ = self.cancel.cancelled() => return,
            lock = host.loading_projects.lock() => lock,
        };
        let revisions = {
            let cache = host.projects.lock().unwrap();
            unknown.retain(|id| !cache.titles.contains_key(id) && !cache.misses.contains_key(id));
            if unknown.is_empty() {
                return;
            }
            cache.revisions.clone()
        };
        let result = self.project_rows(None).await;
        // A cancelled lookup says nothing about whether other callers can find the title.
        if result.is_err() && self.cancel.is_cancelled() {
            return;
        }
        let mut cache = host.projects.lock().unwrap();
        if let Ok(rows) = result {
            // Replace the snapshot while preserving any creates or renames that won the race.
            let Projects {
                titles,
                revisions: current,
                ..
            } = &mut *cache;
            titles.retain(|id, _| revisions.get(id) != current.get(id));
            for row in rows {
                if let Some(id) = project_id(&row)
                    && revisions.get(id) == cache.revisions.get(id)
                {
                    cache.remember(&row);
                }
            }
        }
        for id in unknown {
            if !cache.titles.contains_key(&id) {
                cache.misses.insert(id, Instant::now());
            }
        }
    }

    fn compact_thread(&self, row: &Value, detail: bool) -> Value {
        let mut thread = pick(row, &["threadId", "title", "status", "settled", "link"]);
        thread["project"] = self.project_title(row);
        if !detail && let Some(id) = string(&row["projectId"]) {
            thread["projectId"] = json!(id);
        }
        if !detail && let Some(archived_at) = string(&row["archivedAt"]) {
            thread["archivedAt"] = json!(archived_at);
        }
        if row["readOnly"] == true {
            thread["readOnly"] = json!(true);
            if let Some(parent) = string(&row["parentThreadId"]) {
                thread["parentThreadId"] = json!(parent);
            }
        }
        // T3 sets it only on the copy that a finished move left behind.
        if row["movedTo"].is_object() {
            thread["movedTo"] = pick(&row["movedTo"], &["environmentId", "label", "threadId"]);
        }
        let fields: &[&str] = if detail {
            &["runtimeMode", "pendingRequestCount", "archived"]
        } else {
            &["updatedAt"]
        };
        for key in fields {
            if let Some(v) = row.get(key) {
                thread[key] = v.clone();
            }
        }
        thread
    }

    pub(super) async fn listing(&self, args: Value) -> Result<Value> {
        let data = self.data(self.label, args).await?;
        if self.label == "t3_project_list" {
            let fleet = self.bridge.has_fleet();
            let mut cache = self.host.projects.lock().unwrap();
            let projects: Vec<_> = records(&data["projects"])
                .map(|row| {
                    cache.remember(row);
                    let mut out = pick(row, &["title", "workspaceRoot"]);
                    out["projectId"] = json!(project_id(row));
                    if fleet && let Some(key) = shared_key(row) {
                        out["repository"] = json!(key);
                    }
                    out
                })
                .collect();
            return Ok(output(
                json!({"projects":projects,"nextCursor":data["nextCursor"]}),
            ));
        }
        let search = self.label == "t3_thread_search";
        let rows: Vec<_> = records(&data[if search { "matches" } else { "threads" }])
            .cloned()
            .collect();
        self.ensure_titles(&rows).await;
        if search {
            let matches: Vec<_> = rows
                .iter()
                .map(|row| {
                    let mut out = pick(row, &["threadId", "title", "source", "link"]);
                    out["project"] = self.project_title(row);
                    out
                })
                .collect();
            Ok(output(json!({"matches":matches})))
        } else {
            let threads: Vec<_> = rows
                .iter()
                .map(|row| self.compact_thread(row, false))
                .collect();
            Ok(output(
                json!({"threads":threads,"nextCursor":data["nextCursor"],"total":data["total"].as_u64().unwrap_or(rows.len() as u64)}),
            ))
        }
    }

    async fn repository_keys(&self, args: &Value) -> Result<Vec<String>> {
        let detail = self
            .data(
                "t3_thread_read",
                json!({"threadId":args["threadId"],"limit":1,"maxCharsPerItem":1}),
            )
            .await?;
        let Some(id) = string(&detail["thread"]["projectId"]) else {
            return Ok(vec![]);
        };
        let project = self
            .data("t3_project_read", json!({"projectId":id}))
            .await?;
        let identity = if project["repositoryIdentity"].is_object() {
            project["repositoryIdentity"].clone()
        } else {
            self.project_rows(Some(id))
                .await?
                .first()
                .map(|row| row["repositoryIdentity"].clone())
                .unwrap_or_default()
        };
        let mut keys: Vec<_> = [
            &identity["canonicalKey"],
            &identity["origin"]["canonicalKey"],
        ]
        .into_iter()
        .filter_map(string)
        .map(str::to_lowercase)
        .filter(|key| KEY.is_match(key))
        .collect();
        keys.dedup();
        Ok(keys)
    }

    pub(super) async fn watch(&self, args: Value) -> Result<Value> {
        // T3 watches the pull request of the thread's branch when a call names none, and that one
        // can be in any repository.
        let url = string(&args["url"]);
        let repo = string(&args["repository"]).filter(|_| !args["number"].is_null());
        if url.is_none() && repo.is_none() {
            return Err("watch_pull_request needs the pull request itself: pass `url`, or `repository` and `number`. Nothing was sent.".into());
        }
        let keys = match self.repository_keys(&args).await {
            Err(Failure::Message(text))
                if text.starts_with("T3 Code connection failed during ") =>
            {
                return Err("T3 Code connection failed while DevSpace looked up the thread's repository for watch_pull_request; the watch was not sent.".into());
            }
            result => result?,
        };
        let Some(first) = keys.first() else {
            return Err("watch_pull_request watches only pull requests of the thread's own repository, and this thread's project has no recognised git remote. Use link_pull_requests to track a pull request without a watch.".into());
        };
        let (key, fields): (_, &[&str]) = if let Some(raw) = url {
            (repository(raw.trim()), &["threadId", "url", "until"])
        } else {
            let host = string(&args["host"]).unwrap_or_else(|| first.split('/').next().unwrap());
            (
                Some(format!("{}/{}", host.trim(), repo.unwrap_or_default().trim()).to_lowercase()),
                &["threadId", "repository", "number", "host", "until"],
            )
        };
        if key.is_some_and(|k| keys.contains(&k)) {
            return Ok(pick(&args, fields));
        }
        Err(Failure::Message(format!(
            "watch_pull_request watches only pull requests of the thread's own repository ({}), and this one is not in it. A watch lets anyone who can comment on the pull request start turns for the thread's agent. Use link_pull_requests to track it without a watch.",
            keys.join(" or ")
        )))
    }

    pub(super) async fn read_thread(&self, mut args: Value) -> Result<Value> {
        let positioned = ["afterPosition", "beforePosition", "itemId"]
            .iter()
            .any(|k| args.get(k).is_some());
        let limit = args["limit"].as_u64().filter(|v| *v > 0).unwrap_or(6);
        let chars = args["maxCharsPerItem"]
            .as_u64()
            .filter(|v| *v > 0)
            .unwrap_or(1500);
        let mut out = json!({});
        let data = if positioned {
            args["limit"] = json!(limit);
            args["maxCharsPerItem"] = json!(chars);
            let after = args["afterPosition"].as_i64().is_some_and(|p| p >= 0);
            let data = self.data(self.label, args).await?;
            let earlier = data["earlierPosition"].as_i64();
            out = json!({"olderAvailable":after||earlier.is_some(),"earlierPosition":earlier,"nextPosition":data["nextPosition"],"hasMore":data["hasMore"]==true});
            data
        } else {
            let view = if args["view"].is_null() {
                json!("messages")
            } else {
                args["view"].take()
            };
            let data = self.tail(&args["threadId"], view, limit, chars).await?;
            let older = data["olderAvailable"] == true;
            out["olderAvailable"] = json!(older);
            out["earlierPosition"] = json!(data["items"][0]["position"].as_i64().filter(|_| older));
            data
        };
        self.ensure_titles(std::slice::from_ref(&data["thread"]))
            .await;
        out["thread"] = self.compact_thread(&data["thread"], true);
        let mut items = Vec::new();
        for row in records(&data["items"]) {
            let mut item = pick(
                row,
                &["position", "itemId", "type", "createdBy", "updatedAt"],
            );
            item["text"] = row["text"].clone();
            item["textTruncated"] = json!(row["textTruncated"] == true);
            item["nextTextOffset"] = row["nextTextOffset"].clone();
            if item["textTruncated"] == true && data["note"].is_string() {
                out["note"] = data["note"].clone();
            }
            items.push(item);
        }
        out["items"] = Value::Array(items);
        Ok(output(out))
    }

    pub(super) async fn tail(
        &self,
        id: &Value,
        view: Value,
        limit: u64,
        chars: u64,
    ) -> Result<Value> {
        let mut out = json!({});
        let mut pages = Vec::new();
        let mut count = 0;
        let mut before = None;
        for i in 0..40 {
            let mut args = json!({"threadId":id,"view":view,"limit":100.min(limit-count),"maxCharsPerItem":chars});
            if let Some(p) = before {
                args["beforePosition"] = json!(p);
            }
            let data = self.data("t3_thread_read", args).await?;
            if i == 0 {
                out["thread"] = data["thread"].clone();
            }
            if out["note"].is_null() {
                out["note"] = data["note"].clone();
            }
            let batch: Vec<_> = records(&data["items"]).cloned().collect();
            let earlier = data["earlierPosition"].as_i64();
            if batch.is_empty() || before.zip(earlier).is_some_and(|(prev, next)| next >= prev) {
                break;
            }
            count += batch.len() as u64;
            pages.push(batch);
            before = earlier;
            if before.is_none() || count >= limit {
                break;
            }
        }
        out["items"] = pages.into_iter().rev().flatten().collect();
        out["olderAvailable"] = json!(before.is_some());
        Ok(out)
    }
}

fn repository(raw: &str) -> Option<String> {
    static PR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(/.+?)/(?:pull|pulls|-/merge_requests|pull-requests|pullrequest)/[0-9]+/?$")
            .unwrap()
    });
    let url = Url::parse(raw).ok()?;
    let host = &url[url::Position::BeforeHost..url::Position::AfterPort];
    // Reject parser ambiguities before choosing the single target sent upstream.
    let lower = raw.to_ascii_lowercase();
    if lower.contains("%2f")
        || lower.contains("%5c")
        || raw.contains('\\')
        || !raw.eq_ignore_ascii_case(&format!("https://{host}{}", url.path()))
    {
        return None;
    }
    Some(format!("{}{}", host, &PR.captures(url.path())?[1]).to_lowercase())
}

fn scrub(value: &mut Value) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(scrub),
        Value::Object(fields) => {
            for (key, value) in fields {
                if matches!(key.as_str(), "remoteUrl" | "canonicalKey")
                    && let Some(s) = value.as_str()
                {
                    *value = json!(clean_url(s));
                } else {
                    scrub(value);
                }
            }
        }
        _ => {}
    }
}

fn clean_url(value: &str) -> String {
    static USER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^([a-z][a-z0-9+.-]*://)[^/?#]*@").unwrap());
    let Ok(mut url) = Url::parse(value) else {
        return USER.replace(value, "$1").into_owned();
    };
    let web = matches!(url.scheme(), "http" | "https");
    if url.password().is_none() && (!web || url.username().is_empty()) {
        return value.into();
    }
    if web {
        let _ = url.set_username("");
    }
    let _ = url.set_password(None);
    url.into()
}
