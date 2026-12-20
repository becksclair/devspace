//! Turns executor results into what MCP clients and the workspace card read.

use serde_json::{Map, Value, json};

use crate::activity::Machine;

/// Tools whose own structured output is public as it is.
const STRUCTURED: [&str; 13] = [
    "download_file",
    "upload_file",
    "open_workspace",
    "workspace_status",
    "close_workspace",
    "show_changes",
    "terminal_start",
    "terminal_read",
    "terminal_write",
    "terminal_resize",
    "terminal_status",
    "terminal_close",
    "multi_read",
];

/// A successful result with only text.
pub fn text(text: &str) -> Value {
    json!({
        "content": [{"type": "text", "text": text}],
        "structuredContent": {"result": text},
    })
}

/// A failed call, as every tool reports it.
pub fn error(message: &str) -> Value {
    json!({"content": [{"type": "text", "text": message}], "isError": true})
}

/// What a caller is told when its arguments do not fit the tool's schema.
pub fn invalid_message(tool: &str, error: &str) -> String {
    format!("Input validation error: Invalid arguments for tool {tool}: {error}")
}

pub fn invalid_arguments(tool: &str, error: &str) -> Value {
    self::error(&invalid_message(tool, error))
}

/// The public result of one executor call. `tool` is the executor's name and
/// `public_tool` the one the client called.
pub fn publish(
    mut result: Value,
    machine: Option<&Machine>,
    workspace_id: &str,
    tool: &str,
    public_tool: &str,
    args: &Value,
) -> Value {
    let failed = result["isError"] == true;
    let content = result["content"].take();
    let own = result["structuredContent"].take();
    let details = result["details"].take();
    let text = content_text(&content);

    let structured = match tool {
        tool if STRUCTURED.contains(&tool) => {
            if own.is_null() {
                json!({})
            } else {
                own.clone()
            }
        }
        "edit_file" => json!({"status": "applied", "result": text}),
        _ => json!({"result": text}),
    };

    let mut payload = Map::from_iter([("content".to_owned(), content.clone())]);
    put(&mut payload, "diff", details["diff"].clone());
    put(
        &mut payload,
        "patch",
        if details["patch"].is_string() {
            details["patch"].clone()
        } else {
            own["patch"].clone()
        },
    );

    let mut card = Map::new();
    put(&mut card, "workspaceId", json!(workspace_id));
    put(&mut card, "machine", json!(machine));
    put(&mut card, "path", args["path"].clone());
    put(&mut card, "terminalOutput", own["output"].clone());
    put(&mut card, "status", structured["status"].clone());
    put(&mut card, "summary", summary(tool, &text, &own, args));
    for key in [
        "root",
        "canonicalRoot",
        "capabilities",
        "worktree",
        "terminal",
        "terminals",
        "truncated",
        "files",
        "agentsFiles",
        "availableAgentsFiles",
        "skills",
        "skillDiagnostics",
        "instruction",
    ] {
        put(&mut card, key, own[key].clone());
    }
    card.insert("payload".into(), payload.into());

    let mut public = json!({
        "content": content,
        "structuredContent": structured,
    });
    if failed {
        public["isError"] = json!(true);
        // Some hosts hand the card only `structuredContent` and `_meta`.
        card.insert("isError".into(), json!(true));
    }
    public["_meta"] = json!({"tool": public_tool, "card": card});
    public
}

fn put(map: &mut Map<String, Value>, key: &str, value: Value) {
    if !value.is_null() {
        map.insert(key.to_owned(), value);
    }
}

fn content_text(content: &Value) -> String {
    let blocks = content.as_array().map(Vec::as_slice).unwrap_or_default();
    blocks
        .iter()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn summary(tool: &str, text: &str, own: &Value, args: &Value) -> Value {
    if tool == "show_changes" {
        return if own["summary"].is_object() {
            own["summary"].clone()
        } else {
            json!({})
        };
    }

    let lines = if text.is_empty() {
        0
    } else {
        text.split('\n').count()
    };
    let mut summary = json!({"lines": lines, "characters": text.encode_utf16().count()});
    let quoted = match tool {
        "run_shell" => "command",
        "grep_files" | "find_files" => "pattern",
        _ => return summary,
    };
    if let Some(value) = args[quoted].as_str() {
        summary[quoted] = json!(shorten(value));
    }
    summary
}

/// One line of at most 180 characters.
fn shorten(text: &str) -> String {
    const MAX: usize = 180;
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= MAX {
        return line;
    }
    line.chars().take(MAX - 1).chain(['…']).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn machine() -> Machine {
        Machine {
            id: "one".into(),
            display_name: "One".into(),
        }
    }

    #[test]
    fn shell_results_keep_their_text_and_mark_failures_in_the_card() {
        let raw = json!({"content": [{"type": "text", "text": "a\nb"}], "isError": true});
        let args = json!({"command": "  ls   -la\n/tmp "});
        let result = publish(raw, Some(&machine()), "gw_1", "run_shell", "bash", &args);

        assert_eq!(result["structuredContent"], json!({"result": "a\nb"}));
        assert_eq!(result["isError"], true);
        assert_eq!(result["_meta"]["tool"], "bash");
        let card = &result["_meta"]["card"];
        assert_eq!(card["isError"], true);
        assert_eq!(
            card["summary"],
            json!({"lines": 2, "characters": 3, "command": "ls -la /tmp"})
        );
        assert_eq!(card["machine"], json!({"id": "one", "displayName": "One"}));
    }

    #[test]
    fn structured_tools_pass_through_and_absent_fields_stay_absent() {
        let raw = json!({
            "content": [{"type": "text", "text": "opened"}],
            "structuredContent": {"workspaceId": "ws_1", "root": "/srv", "skills": []},
        });
        let result = publish(
            raw,
            None,
            "ws_1",
            "open_workspace",
            "open_workspace",
            &json!({}),
        );

        assert_eq!(result["structuredContent"]["root"], "/srv");
        assert!(result.get("isError").is_none());
        let card = result["_meta"]["card"].as_object().unwrap();
        assert_eq!(card["skills"], json!([]));
        for absent in ["machine", "isError", "status", "path"] {
            assert!(!card.contains_key(absent), "{absent}");
        }
    }

    #[test]
    fn edits_expose_their_patch_to_the_card() {
        let raw = json!({
            "content": [{"type": "text", "text": "done"}],
            "details": {"diff": "-a", "patch": "@@"},
        });
        let args = json!({"path": "a.txt"});
        let result = publish(raw, None, "ws_1", "edit_file", "edit", &args);

        assert_eq!(
            result["structuredContent"],
            json!({"status": "applied", "result": "done"})
        );
        let card = &result["_meta"]["card"];
        assert_eq!(
            (&card["path"], &card["status"]),
            (&json!("a.txt"), &json!("applied"))
        );
        assert_eq!(
            (&card["payload"]["diff"], &card["payload"]["patch"]),
            (&json!("-a"), &json!("@@"))
        );
    }

    #[test]
    fn long_commands_are_cut_to_180_characters() {
        let short = shorten(&"é".repeat(200));
        assert_eq!(short.chars().count(), 180);
        assert!(short.ends_with('…'));
    }
}
