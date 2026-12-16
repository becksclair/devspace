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

/// The executor tool behind a public name.
pub fn executor_name<'a>(settings: &Settings, tool: &'a str) -> &'a str {
    let long = SHORT
        .iter()
        .find(|(_, short, _)| settings.short_names && *short == tool);
    long.map_or(tool, |(name, ..)| name)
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
    let listed = |name: &str| match name {
        "workspace_activity" => gateway && settings.widgets == Widgets::Workspace,
        "show_changes" => gateway || settings.widgets == Widgets::Changes,
        "grep_files" | "find_files" | "list_directory" => !settings.minimal_tools,
        name => node_repl || !NODE_REPL_TOOLS.contains(&name),
    };
    let all = CATALOG["tools"]
        .as_array()
        .expect("catalog.json lists tools");

    all.iter()
        .filter(|tool| listed(tool["name"].as_str().unwrap_or_default()))
        .map(|tool| describe(settings, tool.clone(), card))
        .collect()
}

fn describe(settings: &Settings, mut tool: Value, card: Option<&str>) -> Value {
    let name = tool["name"].as_str().unwrap_or_default().to_owned();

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
        assert_eq!(gateway.len(), 22);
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
        assert_eq!(tools(&settings, true, false, None).len(), 19);

        settings.minimal_tools = true;
        settings.widgets = Widgets::Full;
        let standalone = tools(&settings, false, true, None);
        assert_eq!(standalone.len(), 17);
        assert!(
            !names(&standalone).contains(&"grep") && !names(&standalone).contains(&"show_changes")
        );
    }

    #[test]
    fn every_public_name_maps_back() {
        for vars in [&[][..], &[("DEVSPACE_TOOL_NAMING", "legacy")]] {
            let settings = settings(vars);
            for tool in CATALOG["tools"].as_array().unwrap() {
                let name = tool["name"].as_str().unwrap();
                assert_eq!(executor_name(&settings, public_name(&settings, name)), name);
            }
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
