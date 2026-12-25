use super::*;
use specs::*;
use tokio::sync::watch;

#[derive(Default)]
pub(super) struct Catalog {
    live: Option<Vec<Value>>,
    loading: Option<watch::Receiver<()>>,
    failed: Option<Instant>,
}

impl Bridge {
    pub async fn tool_definitions(&self) -> Vec<Value> {
        let wait = {
            let catalog = self.0.catalog.lock().unwrap();
            if let Some(tools) = &catalog.live {
                return tools.clone();
            }
            !catalog
                .failed
                .is_some_and(|t| t.elapsed() < Duration::from_secs(60))
        };
        let mut load = self.refresh_catalog();
        if wait {
            let _ = tokio::time::timeout(Duration::from_secs(3), load.changed()).await;
        }
        let mut catalog = self.0.catalog.lock().unwrap();
        if let Some(tools) = &catalog.live {
            return tools.clone();
        }
        if wait {
            catalog.failed = Some(Instant::now());
        }
        definitions(&HashMap::new(), self.0.store.is_some(), self.has_fleet())
    }

    pub(super) fn refresh_catalog(&self) -> watch::Receiver<()> {
        let mut catalog = self.0.catalog.lock().unwrap();
        if let Some(load) = &catalog.loading {
            return load.clone();
        }
        let (tx, rx) = watch::channel(());
        catalog.loading = Some(rx.clone());
        let bridge = self.clone();
        tokio::spawn(async move {
            let result = bridge.load_catalog().await;
            let mut catalog = bridge.0.catalog.lock().unwrap();
            if let Ok(tools) = result {
                catalog.live = Some(tools);
            }
            catalog.loading = None;
            let _ = tx.send(());
        });
        rx
    }

    async fn load_catalog(&self) -> Result<Vec<Value>> {
        let call = Call {
            bridge: self,
            label: "tools/list",
            cancel: CancellationToken::new(),
            host: &self.0.local,
        };
        let mut tools = HashMap::new();
        let mut args = json!({});
        for _ in 0..20 {
            let data = call.request("tools/list", args, true).await?;
            if !data["tools"].is_array() {
                return Err(UNREACHABLE.into());
            }
            for tool in records(&data["tools"]) {
                if let Some(name) = string(&tool["name"])
                    && TOOL_NAMES.contains(&name)
                {
                    tools.insert(name.to_owned(), tool.clone());
                }
            }
            let Some(cursor) = string(&data["nextCursor"]) else {
                break;
            };
            args = json!({"cursor":cursor});
        }
        Ok(definitions(
            &tools,
            self.0.store.is_some(),
            self.has_fleet(),
        ))
    }
}

fn definitions(live: &HashMap<String, Value>, events: bool, fleet: bool) -> Vec<Value> {
    SPECS
        .iter()
        .chain(fleet.then_some(&MOVE_SPEC))
        .map(|spec| definition(spec, live.get(spec.name), events, fleet))
        .collect()
}

fn definition(spec: &Spec, tool: Option<&Value>, events: bool, fleet: bool) -> Value {
    let mut schema = if spec.name == INBOX {
        let mut schema = inbox_schema();
        if events {
            schema["properties"]["reader"] = json!({
                "type":"string", "minLength":1,
                "description":"Name of this inbox cursor. Defaults to \"default\"."
            });
            schema["properties"]["recentEventsCursor"] = json!({
                "type":"string",
                "description":"Continue recentEvents with the cursor from the previous page and the same explicit since and projectIds."
            });
        }
        schema
    } else if spec.name == MOVE {
        move_schema()
    } else if let Some(tool) = tool
        && tool["inputSchema"].is_object()
    {
        trim_schema(spec.name, tool["inputSchema"].clone())
    } else {
        json!({"type":"object"})
    };
    if fleet {
        add_machines(spec.name, &mut schema);
    }
    wire_schema(&mut schema);
    schema["$schema"] = json!("https://json-schema.org/draft/2020-12/schema");
    let (summary, note) = if fleet {
        fleet_text(spec)
    } else {
        (spec.summary, spec.note.to_owned())
    };
    let mut body = summary.to_owned();
    if let Some(tool) = tool {
        let original = tool["description"].as_str().unwrap_or_default();
        let (text, unmatched) = rewrite(spec, original);
        if !unmatched.is_empty() {
            eprintln!(
                "{}",
                json!({
                    "event":"t3_bridge_description_rewrite_unmatched",
                    "level":"warn", "tool":spec.name,"unmatched":unmatched
                })
            );
        }
        if !spec.own_description && !original.is_empty() {
            body = text;
        }
    }
    if !note.is_empty() {
        body.push(' ');
        body.push_str(&note);
    }
    let guidance = if fleet {
        format!("{T3_GUIDANCE} {FLEET_GUIDANCE}")
    } else {
        T3_GUIDANCE.to_owned()
    };
    json!({
        "name":spec.name, "title":spec.title, "description":format!("{body}\n{guidance}"),
        "inputSchema":schema,
        "annotations":{
            "readOnlyHint":spec.read_only,
            "destructiveHint":!spec.read_only,
            "openWorldHint":!spec.read_only
        },
        "_meta":{}
    })
}

/// Adds what the tools accept once they cover several machines.
fn add_machines(name: &str, schema: &mut Value) {
    if matches!(name, INBOX | "t3_environment_links") {
        return;
    }
    if !schema["properties"].is_object() {
        schema["properties"] = json!({});
    }
    let fields = &mut schema["properties"];
    fields["environmentId"] = json!({
        "type":"string", "minLength":1,
        "description":match name {
            "t3_thread_launch" => "Start on exactly this machine: its environmentId or name. Omit it to let DevSpace place a shared project.",
            MOVE => "The machine the thread is on now: its environmentId or name. Omit it to let DevSpace find the thread.",
            _ => "The machine to use: its environmentId or name from t3_environment_links.",
        }
    });
    for field in ["threadId", "targetThreadId"] {
        if let Some(schema) = fields.get_mut(field) {
            let text = schema["description"].as_str().unwrap_or_default();
            let text = format!("{text} A T3 thread link also works, and names the machine.");
            schema["description"] = json!(text.trim());
        }
    }
    if matches!(name, "t3_thread_list" | "t3_project_list") {
        fields["cursor"] = json!({
            "anyOf":[{"type":"string"}, {"type":"integer","minimum":0}],
            "description":"The nextCursor of the previous page. A number works only with environmentId."
        });
    }
}

// Preserve the MCP descriptors clients saw after the TypeScript SDK's Zod conversion.
fn wire_schema(schema: &mut Value) {
    if !schema.is_object() {
        return;
    }
    if schema["type"] == "object" {
        if schema["properties"].is_null() {
            schema["properties"] = json!({});
        }
        if schema["additionalProperties"].is_null() || schema["additionalProperties"] == true {
            schema["additionalProperties"] = json!({});
        }
    }
    if schema["type"] == "integer" && schema["maximum"].is_null() {
        schema["maximum"] = json!(9_007_199_254_740_991_i64);
    }
    if schema["anyOf"].is_array() && schema["anyOf"] == json!([{"type":"string"},{"type":"null"}]) {
        remove(schema, &["anyOf"]);
        schema["type"] = json!(["string", "null"]);
    }
    if let Some(fields) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        fields.values_mut().for_each(wire_schema);
    }
    for key in ["items", "additionalProperties"] {
        if let Some(field) = schema.get_mut(key) {
            wire_schema(field);
        }
    }
    for key in ["anyOf", "oneOf", "allOf"] {
        if let Some(variants) = schema.get_mut(key).and_then(Value::as_array_mut) {
            variants.iter_mut().for_each(wire_schema);
        }
    }
}

fn rewrite(spec: &Spec, description: &str) -> (String, Vec<&'static str>) {
    static OMIT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\s*Omit `threadId` for this thread\.?").unwrap());
    static DROP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\bthis thread\b|\binherit|\byours\b|\benvironmentId\b").unwrap()
    });
    static BREAK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([.!?])\s+").unwrap());
    let mut unmatched = vec![];
    let mut text = OMIT.replace_all(description, "").into_owned();
    for &(from, to) in spec.rewrites {
        if text.contains(from) {
            text = text.replacen(from, to, 1);
        } else {
            unmatched.push(from);
        }
    }
    let drop = spec
        .drop_pattern
        .map(|pattern| Regex::new(pattern).unwrap());
    let text = BREAK
        .replace_all(&text, "$1\0")
        .split('\0')
        .filter(|s| {
            !s.trim().is_empty()
                && !DROP.is_match(s)
                && !drop.as_ref().is_some_and(|r| r.is_match(s))
        })
        .collect::<Vec<_>>()
        .join(" ");
    (text.trim().to_owned(), unmatched)
}

fn trim_schema(name: &str, mut schema: Value) -> Value {
    schema["type"] = json!("object");
    if schema["additionalProperties"] == false {
        remove(&mut schema, &["additionalProperties"]);
    }
    let mut props = schema
        .get_mut("properties")
        .map(Value::take)
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    remove(&mut props, &["environmentId"]);
    match name {
        "t3_pending_request" => {
            if let Some(actions) = props
                .pointer_mut("/action/enum")
                .and_then(Value::as_array_mut)
            {
                actions.retain(|a| a.as_str().is_some_and(|s| QUESTION_ACTIONS.contains(&s)));
            }
        }
        "t3_thread_list" if props["settled"].is_object() => {
            props["settled"] = json!({
                "anyOf": [{"type": "boolean"}, {"type": "string", "const": "all"}],
                "description": THREAD_LIST_SETTLED_DESCRIPTION,
            });
        }
        "t3_thread_launch" => remove(&mut props, LAUNCH_HIDDEN),
        "t3_project_create" => props = pick(&props, CREATE),
        "t3_project_update" => props = pick(&props, UPDATE),
        "watch_pull_request" => {
            // T3's "Default: branch PR." does not hold here: `watch` refuses a call that names none.
            if let Some(number) = props.get_mut("number") {
                remove(number, &["description"]);
            }
            if props["until"].is_object() {
                props["until"]["description"] = json!(WATCH_UNTIL_DESCRIPTION);
            }
        }
        "t3_thread_wait" if props["timeoutMs"].is_object() => {
            props["timeoutMs"]["description"] = json!("Default 20000, max 25000.")
        }
        "schedule_task" => {
            remove(&mut props, SCHEDULE_HIDDEN);
            if props["schedule"].is_object() {
                props["schedule"]["description"] = json!(SCHEDULE_DESCRIPTION);
                if let Some(fields) = props["schedule"].get_mut("properties") {
                    remove(fields, WEBHOOK);
                    if let Some(kinds) = fields
                        .pointer_mut("/type/enum")
                        .and_then(Value::as_array_mut)
                    {
                        kinds.retain(|kind| kind != "webhook");
                    }
                }
            }
        }
        _ => {}
    }
    if matches!(name, "t3_thread_launch" | "t3_thread_configure")
        && let Some(options) = props.pointer_mut("/modelSelection/properties/options")
        && options["type"] == "object"
    {
        *options = json!({"anyOf":[options,{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"value":{"type":["string","boolean"]}},"required":["id","value"]}},{"type":"null"}]});
    }
    let mut required: Vec<_> = schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|key| props.get(*key).is_some())
        .map(str::to_owned)
        .collect();
    if THREAD_REQUIRED_TOOLS.contains(&name) {
        if props["threadId"].is_null() {
            props["threadId"] = json!({"type":"string"});
        }
        if !required.iter().any(|k| k == "threadId") {
            required.push("threadId".into());
        }
    }
    schema["properties"] = props;
    if required.is_empty() {
        remove(&mut schema, &["required"]);
    } else {
        schema["required"] = json!(required);
    }
    schema
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nightly_snapshot_matches_the_reviewed_surface() {
        let snapshot: Value =
            serde_json::from_str(include_str!("../../../src/testing/t3-tools.snapshot.json"))
                .unwrap();
        let mut upstream: HashSet<_> = records(&snapshot["tools"])
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            TOOL_NAMES.len(),
            TOOL_NAMES.iter().collect::<HashSet<_>>().len()
        );
        for spec in SPECS.iter().filter(|s| s.name != INBOX) {
            assert!(
                upstream.remove(spec.name),
                "missing upstream tool {}",
                spec.name
            );
            let tool = records(&snapshot["tools"])
                .find(|t| t["name"] == spec.name)
                .unwrap();
            let (_, unmatched) = rewrite(spec, tool["description"].as_str().unwrap());
            assert!(
                unmatched.is_empty(),
                "{} has stale description rewrites: {unmatched:?}",
                spec.name
            );
            let live = definition(spec, Some(tool), false, false);
            let schema = &live["inputSchema"];
            assert!(schema["properties"].get("environmentId").is_none());
            if THREAD_REQUIRED_TOOLS.contains(&spec.name) {
                assert!(
                    schema["required"]
                        .as_array()
                        .unwrap()
                        .contains(&json!("threadId"))
                );
            }
        }
        // New names need an explicit decision during nightly sync. Never expose them by default.
        assert_eq!(upstream, CAPTURED_UNBRIDGED_TOOLS.iter().copied().collect());
    }

    #[test]
    fn the_catalog_names_machines_only_with_a_fleet() {
        let snapshot: Value =
            serde_json::from_str(include_str!("../../../src/testing/t3-tools.snapshot.json"))
                .unwrap();
        for spec in SPECS {
            let tool = records(&snapshot["tools"]).find(|t| t["name"] == spec.name);
            let tool = definition(spec, tool, true, true);
            let text = tool["description"].as_str().unwrap();
            for stale in ["this machine only", "cannot be started on a linked machine"] {
                assert!(!text.contains(stale), "{}: {stale}", spec.name);
            }
            let covers_all = matches!(spec.name, INBOX | "t3_environment_links");
            let machine = tool["inputSchema"]["properties"].get("environmentId");
            assert_eq!(machine.is_none(), covers_all, "{}", spec.name);
        }
    }

    #[test]
    fn upstream_changes_cannot_add_approval_actions() {
        let mut schema =
            json!({"properties":{"action":{"enum":["list","read","respond","approve"]}}});
        schema = trim_schema("t3_pending_request", schema);
        assert_eq!(
            schema["properties"]["action"]["enum"],
            json!(["list", "read", "respond"])
        );
        let mut args = json!({"threadId":"fixture","action":"approve"});
        assert!(shape("t3_pending_request", &mut args, true).is_err());
    }
}
