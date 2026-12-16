// The inventory uses real tool names. Schemas deliberately use synthetic arguments.
const observations = [
  "doctor",
  "status",
  "list_resources",
  "observe",
  "capture_screen",
  "phone_accessibility_tree",
  "phone_notifications",
  "capture_desktop",
];
const actions = [
  "setup_desktop",
  "session_presence",
  "activate_window",
  "desktop_semantic",
  "desktop_toggle",
  "desktop_scroll",
  "desktop_pointer",
  "desktop_keyboard",
  "desktop_action",
  "desktop_set_value",
  "browser_open",
  "browser_navigate",
  "browser_scroll",
  "browser_input",
  "browser_claim_tab",
  "phone_connection",
  "phone_pair_wireless",
  "phone_setup",
  "phone_app_force_stop",
  "phone_pointer",
  "phone_keyboard",
  "phone_notification_action",
  "phone_notification_reply",
  "phone_app_action",
  "phone_app_install",
  "phone_content",
  "phone_clipboard",
  "phone_editor",
  "phone_camera",
  "phone_storage",
  "phone_node_action",
  "phone_global_action",
  "phone_key_event",
];
const string = { type: "string" };
const selectors = { session_id: string, device_id: string, alias: string };
const surface = { type: "string", enum: ["phone", "browser", "desktop"], description: "Choose a fixture surface." };
function schema(name) {
  if (name === "list_resources")
    return { properties: { surface, resource: string, target: string }, required: ["surface", "resource"] };
  if (name.startsWith("phone_"))
    return { properties: { ...selectors, operation: string, limit: { type: "integer", minimum: 1 } } };
  if (name.startsWith("browser_")) return { properties: { target: string, urls: { type: "array", items: string } } };
  if (name.startsWith("desktop_"))
    return { properties: { point: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } } } };

  return { properties: { surface, ...selectors, include_accessibility: { type: "boolean" } } };
}
export const skyTools = [...observations, ...actions].map((name) => ({
  name,
  description: `Synthetic ${name}.`,
  inputSchema: { type: "object", ...schema(name) },
  annotations: observations.includes(name)
    ? { readOnlyHint: true }
    : { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
}));
