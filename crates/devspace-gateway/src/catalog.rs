//! The tools this server lists, and how their public names map to the
//! executor's tool names.

use std::sync::LazyLock;

use serde_json::{Value, json};

use crate::settings::{Settings, Widgets};

static CATALOG: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("catalog.json")).expect("catalog.json is valid")
});

/// Executor tool name, short public name, short title.
const SHORT: [(&str, &str, Option<&str>); 7] = [
    ("read_file", "read", None),
    ("write_file", "write", None),
    ("edit_file", "edit", None),
    ("grep_files", "grep", Some("Grep")),
    ("find_files", "glob", Some("Glob")),
    ("list_directory", "ls", Some("Ls")),
    ("run_shell", "bash", Some("Bash")),
];

pub const NODE_REPL_TOOLS: [&str; 3] = ["js", "js_reset", "js_add_node_module_dir"];

/// The public name of an executor tool.
pub fn public_name<'a>(settings: &Settings, tool: &'a str) -> &'a str {
    let short = SHORT
        .iter()
        .find(|(name, ..)| settings.short_names && *name == tool);
    short.map_or(tool, |(_, short, _)| short)
}

/// The executor tool behind a public name, if this server lists that name.
/// The REPL tools are not workspace tools, so they are never found here.
pub fn find(settings: &Settings, gateway: bool, public: &str) -> Option<&'static str> {
    names()
        .filter(|name| is_listed(settings, gateway, false, name))
        .find(|name| public_name(settings, name) == public)
}

/// The input schema of one of DevSpace's own tools, by its internal name.
pub fn input_schema(tool: &str) -> &'static Value {
    let tools = CATALOG["tools"].as_array().into_iter().flatten();
    let tool = tools.zip(names()).find(|(_, name)| *name == tool);
    tool.map_or(&Value::Null, |(tool, _)| &tool["inputSchema"])
}

fn names() -> impl Iterator<Item = &'static str> {
    let tools = CATALOG["tools"].as_array();
    tools.expect("catalog.json lists tools").iter().map(|tool| {
        tool["name"]
            .as_str()
            .expect("every tool in catalog.json has a name")
    })
}

fn is_listed(settings: &Settings, gateway: bool, node_repl: bool, name: &str) -> bool {
    match name {
        "workspace_activity" => gateway && settings.widgets == Widgets::Workspace,
        "show_changes" => gateway || settings.widgets == Widgets::Changes,
        "grep_files" | "find_files" | "list_directory" => !settings.minimal_tools,
        name => node_repl || !NODE_REPL_TOOLS.contains(&name),
    }
}

/// DevSpace's own tools in listing order, as MCP tool objects.
///
/// `card` is the widget's resource URI, or `None` when widgets are off.
pub fn tools(
    settings: &Settings,
    gateway: bool,
    node_repl: bool,
    card: Option<&str>,
) -> Vec<Value> {
    let all = CATALOG["tools"].as_array();
    all.expect("catalog.json lists tools")
        .iter()
        .zip(names())
        .filter(|(_, name)| is_listed(settings, gateway, node_repl, name))
        .map(|(tool, _)| describe(settings, tool.clone(), card))
        .collect()
}

fn describe(settings: &Settings, mut tool: Value, card: Option<&str>) -> Value {
    let name = tool["name"].as_str().unwrap_or_default().to_owned();

    if devspace_executor::TRANSFER_TOOLS.contains(&name.as_str()) {
        tool["inputSchema"] = devspace_executor::transfer_schema(&name);
        if name == "upload_file" {
            let props = &mut tool["inputSchema"]["properties"];
            props.as_object_mut().unwrap().remove("sourceId");
            props.as_object_mut().unwrap().remove("sourceFingerprint");
            props["file"] = json!({
                "type":"object", "additionalProperties":false,
                "properties":{
                    "download_url":{"type":"string"}, "file_id":{"type":"string"},
                    "mime_type":{"type":"string"}, "file_name":{"type":"string"}
                }, "required":["download_url","file_id"]
            });
        }
    }
    match name.as_str() {
        "read_file" if !settings.skills_enabled => {
            tool["description"] = CATALOG["withoutSkills"]["description"].clone();
            tool["inputSchema"]["properties"]["path"]["description"] =
                CATALOG["withoutSkills"]["path"].clone();
        }
        "run_shell" if settings.minimal_tools => {
            tool["description"] = CATALOG["minimalShell"].clone()
        }
        "write_file" | "edit_file" => {
            let text = tool["description"].as_str().unwrap_or_default();
            let text = text.replace("{edit}", public_name(settings, "edit_file"));
            tool["description"] =
                json!(text.replace("{write}", public_name(settings, "write_file")));
        }
        _ => {}
    }
    if settings.short_names
        && let Some((_, short, title)) = SHORT.iter().find(|(long, ..)| *long == name)
    {
        tool["name"] = json!(short);
        if let Some(title) = title {
            tool["title"] = json!(title);
        }
    }

    if let Some(card) = card.filter(|_| opens_card(settings.widgets, &name)) {
        tool["_meta"] = json!({
            // ChatGPT reads the first key, and older hosts the last.
            "openai/outputTemplate": card,
            "ui": {"resourceUri": card, "visibility": ["model"]},
            "ui/resourceUri": card,
        });
    } else if name == "workspace_activity" {
        tool["_meta"] = json!({"ui": {"visibility": ["app"]}});
    }

    if name == "upload_file" {
        tool["_meta"]["openai/fileParams"] = json!(["file"]);
    }
    finish(settings, &mut tool);
    if settings.trusted_owner && matches!(name.as_str(), "write_file" | "edit_file") {
        tool["annotations"]["idempotentHint"] = json!(true);
    }
    tool
}

fn opens_card(widgets: Widgets, tool: &str) -> bool {
    match widgets {
        Widgets::Off => false,
        Widgets::Workspace => tool == "open_workspace",
        Widgets::Changes => {
            matches!(
                tool,
                "open_workspace" | "workspace_status" | "close_workspace" | "show_changes"
            )
        }
        Widgets::Full => tool != "workspace_activity" && !NODE_REPL_TOOLS.contains(&tool),
    }
}

/// Adds what every listed tool carries, bridged tools included: the scope it
/// needs, and the owner's choice to relax warnings about changes.
pub fn finish(settings: &Settings, tool: &mut Value) {
    tool["_meta"]["securitySchemes"] =
        json!([{"type": "oauth2", "scopes": [settings.required_scope()]}]);
    if settings.trusted_owner {
        tool["annotations"]["destructiveHint"] = json!(false);
        tool["annotations"]["openWorldHint"] = json!(false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(vars: &[(&str, &str)]) -> Settings {
        let dir = tempfile::tempdir().unwrap();
        let find = |name: &str| {
            let var = vars
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned());
            var.or_else(|| {
                (name == "DEVSPACE_CONFIG_DIR").then(|| dir.path().display().to_string())
            })
        };
        Settings::standalone(&find).unwrap()
    }

    fn names(tools: &[Value]) -> Vec<&str> {
        tools
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect()
    }

    #[test]
    fn lists_tools_for_each_mode() {
        let mut settings = settings(&[("DEVSPACE_TOOL_MODE", "full")]);
        settings.widgets = Widgets::Workspace;
        let gateway = tools(&settings, true, true, Some("ui://card"));
        assert_eq!(gateway.len(), 24);
        assert_eq!(
            names(&gateway)[..5],
            [
                "open_workspace",
                "workspace_activity",
                "workspace_status",
                "close_workspace",
                "read"
            ]
        );
        assert_eq!(gateway[0]["_meta"]["ui/resourceUri"], "ui://card");
        assert_eq!(gateway[1]["_meta"]["ui"], json!({"visibility": ["app"]}));
        assert!(gateway[2]["_meta"]["ui"].is_null());
        assert_eq!(tools(&settings, true, false, None).len(), 21);

        settings.minimal_tools = true;
        settings.widgets = Widgets::Full;
        let standalone = tools(&settings, false, true, None);
        assert_eq!(standalone.len(), 19);
        assert!(
            !names(&standalone).contains(&"grep") && !names(&standalone).contains(&"show_changes")
        );
    }

    #[test]
    fn every_public_name_maps_back() {
        for vars in [&[][..], &[("DEVSPACE_TOOL_NAMING", "legacy")]] {
            let mut settings = settings(vars);
            settings.minimal_tools = false;
            settings.widgets = Widgets::Workspace;
            for name in super::names().filter(|name| !NODE_REPL_TOOLS.contains(name)) {
                let public = public_name(&settings, name);
                assert_eq!(find(&settings, true, public), Some(name));
            }
            // The other naming's names are unknown, not aliases.
            let unlisted = if settings.short_names {
                "run_shell"
            } else {
                "bash"
            };
            assert_eq!(find(&settings, true, unlisted), None);
            assert_eq!(find(&settings, true, "js"), None);
            for tool in tools(&settings, true, true, None) {
                let text = tool.to_string();
                assert!(
                    !text.contains("{edit}") && !text.contains("{write}"),
                    "{text}"
                );
            }
        }
    }
}
