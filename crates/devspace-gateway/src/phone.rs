//! Sky CUA's phone support: guidance added to opened workspaces, and argument
//! clean-up for phone tools, whose real schema is stricter than the listed one.

use std::{collections::BTreeSet, path::Path};

use serde_json::{Map, Value, json};

use crate::settings::Settings;

const GUIDE_PATH: &str = ".devspace/phone-AGENTS.md";
const GUIDE: &str = "# Phone
Confirm the target device with list_resources(surface=phone, resource=devices). After a disconnect, use phone_connection(operation=connect) and discard the old session.
Check capabilities and installed apps on that device. Wait for the intended screen and confirm focus before typing.
Use coordinates and phone_snapshot_id from the same observation. Observe again after a screen change or stale snapshot.";

const SKILL_NAME: &str = "phone-use";
const SKILL_PATH: &str = ".devspace/skills/phone-use/SKILL.md";

fn skill(settings: &Settings) -> Option<String> {
    let path = settings.sky_cua_root.join("skills/phone-use/SKILL.md");
    let text = std::fs::read_to_string(path).ok()?;
    (!text.trim().is_empty()).then_some(text)
}

/// The text of a guidance file that exists only in `open_workspace` results.
pub fn read(settings: &Settings, path: &str) -> Option<String> {
    match path {
        GUIDE_PATH => Some(GUIDE.to_owned()),
        SKILL_PATH => skill(settings),
        _ => None,
    }
}

/// Adds the phone guidance to an `open_workspace` result, or removes Sky CUA's
/// skills from it when the session has turned Sky CUA off.
pub fn adjust_opened(
    settings: &Settings,
    disabled: &BTreeSet<String>,
    loaded_skills: &[String],
    result: &mut Value,
) {
    if disabled.contains("sky-cua") {
        for pointer in [
            "/structuredContent/skills",
            "/structuredContent/skillDiagnostics",
            "/_meta/card/skills",
        ] {
            if let Some(Value::Array(skills)) = result.pointer_mut(pointer) {
                skills.retain(|skill| {
                    let name = skill["name"].as_str().or(skill["id"].as_str());
                    !is_sky_skill(
                        &settings.sky_cua_root,
                        name.unwrap_or_default(),
                        skill["path"].as_str().unwrap_or_default(),
                    )
                });
            }
        }
        return;
    }

    let mut files = vec![json!({"path": GUIDE_PATH, "content": GUIDE})];
    if !loaded_skills.iter().any(|name| name == SKILL_NAME)
        && let Some(text) = skill(settings)
    {
        files.push(json!({"path": SKILL_PATH, "content": text}));
    }

    for pointer in ["/structuredContent", "/_meta/card"] {
        let Some(Value::Object(target)) = result.pointer_mut(pointer) else {
            continue;
        };
        for file in &files {
            add_file(target, "agentsFiles", file.clone());
            add_file(
                target,
                "availableAgentsFiles",
                json!({"path": file["path"]}),
            );
        }
        if let Some(Value::String(text)) = target.get_mut("instruction") {
            text.push_str(" See agentsFiles for phone guidance.");
        }
    }
}

fn add_file(target: &mut Map<String, Value>, key: &str, file: Value) {
    let files = target.entry(key).or_insert_with(|| json!([]));
    if !files.is_array() {
        *files = json!([]);
    }
    let files = files.as_array_mut().expect("made an array above");
    if !files.iter().any(|known| known["path"] == file["path"]) {
        files.push(file);
    }
}

pub fn is_sky_skill(sky_cua_root: &Path, name: &str, path: &str) -> bool {
    path.contains("sky-cua")
        || path.contains(&*sky_cua_root.to_string_lossy())
        || matches!(name, "phone-use" | "browser-use" | "computer-use")
}

const SELECTORS: [&str; 4] = ["session_id", "device_id", "alias", "serial"];

/// Keeps one device selector and drops arguments the operation does not take.
pub fn clean_arguments(tool: &str, args: Map<String, Value>) -> Map<String, Value> {
    let phone = tool.starts_with("phone_");
    if !phone
        && !matches!(
            tool,
            "observe" | "capture_screen" | "list_resources" | "status"
        )
    {
        return args;
    }

    let mut args = args;
    let given = |args: &Map<String, Value>, key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .is_some_and(|text| !text.trim().is_empty())
    };
    // The first selector given is the most specific one.
    let mut chosen = false;
    for key in SELECTORS {
        if given(&args, key) {
            if chosen {
                args.remove(key);
            }
            chosen = true;
        }
    }

    let text = |key: &str| args.get(key).and_then(Value::as_str).unwrap_or_default();
    let on_phone = text("surface") == "phone";
    let operation = text("operation").to_owned();
    let allowed: Option<(bool, &[&str])> = match (tool, operation.as_str()) {
        ("observe", _) if on_phone => Some((
            true,
            &[
                "surface",
                "include_accessibility",
                "include_notifications",
                "backend",
            ],
        )),
        ("capture_screen", _) if on_phone => Some((true, &["surface", "backend"])),
        ("list_resources", _) if on_phone && text("resource") == "devices" => Some((
            true,
            &[
                "surface",
                "resource",
                "include_system",
                "include_mdns",
                "filter",
                "limit",
                "query",
            ],
        )),
        ("list_resources", _) if on_phone => Some((
            true,
            &[
                "surface",
                "resource",
                "include_system",
                "filter",
                "limit",
                "query",
            ],
        )),
        ("status", _) if matches!(text("component"), "phone" | "phone_companion") => {
            Some((true, &["component", "refresh_devices"]))
        }

        ("phone_pointer", operation) => Some((
            true,
            match operation {
                "tap" => &[
                    "operation",
                    "appshot_id",
                    "phone_snapshot_id",
                    "use_device_coordinates",
                    "x",
                    "y",
                ],
                "long_press" => &[
                    "operation",
                    "appshot_id",
                    "phone_snapshot_id",
                    "use_device_coordinates",
                    "x",
                    "y",
                    "duration_ms",
                ],
                "double_tap" => &[
                    "operation",
                    "appshot_id",
                    "phone_snapshot_id",
                    "use_device_coordinates",
                    "x",
                    "y",
                    "interval_ms",
                ],
                "swipe" => &[
                    "operation",
                    "appshot_id",
                    "phone_snapshot_id",
                    "use_device_coordinates",
                    "start_x",
                    "start_y",
                    "end_x",
                    "end_y",
                    "duration_ms",
                ],
                _ => &[
                    "operation",
                    "appshot_id",
                    "phone_snapshot_id",
                    "use_device_coordinates",
                ],
            },
        )),
        ("phone_keyboard", operation) => Some((
            true,
            match operation {
                "type_text" => &["operation", "appshot_id", "text"],
                "press_key" => &["operation", "appshot_id", "key"],
                _ => &["operation", "appshot_id", "text", "key"],
            },
        )),
        ("phone_app_action", "launch") => Some((true, &["operation", "package_name"])),
        ("phone_app_action", _) => Some((true, &["operation", "package_name", "intent_uri"])),
        ("phone_notification_action", "action") => {
            Some((true, &["operation", "appshot_id", "event_id", "action_id"]))
        }
        ("phone_notification_action", _) => Some((true, &["operation", "appshot_id", "event_id"])),
        ("phone_accessibility_tree" | "phone_notifications", _) => {
            Some((true, &["node_limit", "limit"]))
        }
        ("phone_app_force_stop", _) => Some((true, &["package_name", "appshot_id"])),

        ("phone_connection", "connect") => Some((
            false,
            &[
                "operation",
                "serial",
                "device_id",
                "alias",
                "backend",
                "install_companion",
                "start_scrcpy",
            ],
        )),
        ("phone_connection", "disconnect") => Some((true, &["operation", "keep_wireless"])),
        ("phone_connection", "refresh") => Some((true, &["operation"])),
        ("phone_connection", _) => Some((
            true,
            &[
                "operation",
                "backend",
                "install_companion",
                "start_scrcpy",
                "keep_wireless",
            ],
        )),
        ("phone_setup", "create_enrollment") => Some((false, &["operation"])),
        ("phone_setup", "install_companion") => {
            Some((true, &["operation", "force_reinstall", "allow_downgrade"]))
        }
        ("phone_setup", "open_settings") => Some((true, &["operation", "screen", "package_name"])),
        ("phone_setup", _) => Some((
            true,
            &[
                "operation",
                "screen",
                "package_name",
                "force_reinstall",
                "allow_downgrade",
            ],
        )),
        _ => None,
    };

    match allowed {
        Some((selectors, allowed)) => args.retain(|key, _| {
            allowed.contains(&key.as_str()) || (selectors && SELECTORS.contains(&key.as_str()))
        }),
        None if phone => args.retain(|key, _| !OTHER_SURFACES.contains(&key.as_str())),
        None => {}
    }

    // Observations often return the same ID under both names.
    if tool == "phone_pointer" && !given(&args, "phone_snapshot_id") && given(&args, "appshot_id") {
        args.insert("phone_snapshot_id".into(), args["appshot_id"].clone());
    }
    args
}

/// Desktop and browser arguments that leak into phone calls.
const OTHER_SURFACES: [&str; 20] = [
    "surface",
    "resource",
    "component",
    "tab_id",
    "target",
    "detail",
    "text_limit",
    "capture_timeout_ms",
    "element_query",
    "element_offset",
    "element_limit",
    "window_id",
    "pid",
    "tty",
    "title",
    "app_id",
    "wm_class",
    "include_accessibility",
    "include_notifications",
    "backend",
];

#[cfg(test)]
mod tests {
    use super::*;

    fn clean(tool: &str, args: Value) -> Value {
        let Value::Object(args) = args else { panic!() };
        Value::Object(clean_arguments(tool, args))
    }

    fn settings(root: &Path) -> Settings {
        let vars = |name: &str| match name {
            "DEVSPACE_CONFIG_DIR" | "DEVSPACE_SKY_CUA_PROJECT_ROOT" => {
                Some(root.display().to_string())
            }
            _ => None,
        };
        Settings::standalone(&vars).unwrap()
    }

    #[test]
    fn keeps_the_most_specific_selector_and_the_operation_arguments() {
        assert_eq!(
            clean(
                "phone_pointer",
                json!({"operation": "tap", "x": 1, "y": 2, "end_x": 3, "device_id": "d", "serial": "s",
                       "session_id": " ", "appshot_id": "a"}),
            ),
            json!({"operation": "tap", "x": 1, "y": 2, "device_id": "d", "session_id": " ",
                   "appshot_id": "a", "phone_snapshot_id": "a"}),
        );
        assert_eq!(
            clean(
                "phone_connection",
                json!({"operation": "connect", "session_id": "s", "backend": "adb"})
            ),
            json!({"operation": "connect", "backend": "adb"}),
        );
        assert_eq!(
            clean("phone_camera", json!({"surface": "phone", "lens": "front"})),
            json!({"lens": "front"}),
        );
    }

    #[test]
    fn gestures_keep_their_point_and_timing() {
        for (operation, timing, other) in [
            ("long_press", "duration_ms", "interval_ms"),
            ("double_tap", "interval_ms", "duration_ms"),
        ] {
            let gesture = json!({"operation": operation, "session_id": "s", "appshot_id": "a",
                "phone_snapshot_id": "p", "use_device_coordinates": false, "x": 0, "y": 7});
            assert_eq!(clean("phone_pointer", gesture.clone()), gesture);

            let mut timed = gesture.clone();
            timed[timing] = json!(0);
            assert_eq!(clean("phone_pointer", timed.clone()), timed);

            let mut noisy = timed.clone();
            noisy["serial"] = json!("r");
            noisy["end_x"] = json!(3);
            noisy[other] = json!(5);
            assert_eq!(clean("phone_pointer", noisy), timed);
        }
    }

    #[test]
    fn only_listing_devices_takes_the_choice_to_search_the_network() {
        for resource in ["devices", "apps", "current_app"] {
            let list = json!({"surface": "phone", "resource": resource, "session_id": "s"});
            assert_eq!(clean("list_resources", list.clone()), list);

            for include in [true, false] {
                let mut chosen = list.clone();
                chosen["include_mdns"] = json!(include);
                let expected = if resource == "devices" {
                    &chosen
                } else {
                    &list
                };
                assert_eq!(
                    clean("list_resources", chosen.clone()),
                    *expected,
                    "{resource}"
                );
            }
        }
    }

    #[test]
    fn leaves_other_surfaces_alone() {
        let browser = json!({"surface": "browser", "tab_id": 4, "detail": "full"});
        assert_eq!(clean("observe", browser.clone()), browser);
        let click = json!({"session_id": "a", "serial": "b"});
        assert_eq!(clean("browser_input", click.clone()), click);
    }

    #[test]
    fn opened_workspaces_gain_guidance_once() {
        let root = tempfile::tempdir().unwrap();
        let skill_dir = root.path().join("skills/phone-use");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "Use the phone").unwrap();
        let settings = settings(root.path());

        let opened = json!({
            "structuredContent": {"agentsFiles": [], "instruction": "Start."},
            "_meta": {"card": {}},
        });
        let mut result = opened.clone();
        adjust_opened(&settings, &BTreeSet::new(), &[], &mut result);
        let structured = &result["structuredContent"];
        assert_eq!(structured["agentsFiles"].as_array().unwrap().len(), 2);
        assert_eq!(
            structured["availableAgentsFiles"][1],
            json!({"path": SKILL_PATH})
        );
        assert_eq!(
            structured["instruction"],
            "Start. See agentsFiles for phone guidance."
        );
        assert_eq!(result["_meta"]["card"]["agentsFiles"][0]["content"], GUIDE);
        assert_eq!(read(&settings, SKILL_PATH).unwrap(), "Use the phone");

        let mut result = opened;
        let loaded = [SKILL_NAME.to_owned()];
        adjust_opened(&settings, &BTreeSet::new(), &loaded, &mut result);
        assert_eq!(
            result["structuredContent"]["agentsFiles"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn sessions_without_sky_cua_see_none_of_its_skills() {
        let root = tempfile::tempdir().unwrap();
        let mut result = json!({
            "structuredContent": {"skills": [{"name": "phone-use", "path": "/a"}, {"name": "mine", "path": "/b"}]},
            "_meta": {"card": {"skills": [{"name": "x", "path": "/opt/sky-cua/skills/x"}]}},
        });
        let disabled = BTreeSet::from(["sky-cua".to_owned()]);
        adjust_opened(&settings(root.path()), &disabled, &[], &mut result);
        assert_eq!(
            result["structuredContent"],
            json!({"skills": [{"name": "mine", "path": "/b"}]})
        );
        assert_eq!(result["_meta"]["card"]["skills"], json!([]));
    }
}
