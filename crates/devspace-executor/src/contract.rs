use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::sync::LazyLock;

include!(concat!(env!("OUT_DIR"), "/contract.rs"));
pub const PROTOCOL_MAJOR: u32 = 1;
static CONTRACT: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("../contract.json")).unwrap());

pub fn validate(tool: &str, mut args: Value) -> Result<Value> {
    if crate::TRANSFER_TOOLS.contains(&tool) {
        normalize(&crate::transfer_schema(tool), &mut args)?;
        return Ok(args);
    }
    let schema = CONTRACT["schemas"].get(tool).context("Unsupported tool")?;
    normalize(schema, &mut args)?;
    Ok(args)
}

// Only the Zod input vocabulary emitted by tool-contract.ts. Strip extra keys
// before fingerprinting, including in nested reads and edits.
fn normalize(schema: &Value, value: &mut Value) -> Result<()> {
    match schema["type"].as_str() {
        Some("object") => {
            let map = value.as_object_mut().context("Expected object")?;
            let props = &schema["properties"];
            map.retain(|key, _| props.get(key).is_some());
            let mut missing = vec![];
            for key in schema["required"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if !map.contains_key(key) {
                    let expected = match props[key]["type"].as_str() {
                        Some("integer") => "number",
                        Some(kind) => kind,
                        None => bail!("Unsupported schema"),
                    };
                    missing.push(format!(
                        "{key}: Invalid input: expected {expected}, received undefined"
                    ));
                }
            }
            ensure!(missing.is_empty(), "{}", missing.join(", "));
            for (key, item) in map {
                normalize(&props[key], item)?;
            }
        }
        Some("array") => {
            let items = value.as_array_mut().context("Expected array")?;
            let n = items.len() as u64;
            ensure!(
                n >= schema["minItems"].as_u64().unwrap_or(0)
                    && n <= schema["maxItems"].as_u64().unwrap_or(u64::MAX),
                "Invalid array length"
            );
            for item in items {
                normalize(&schema["items"], item)?;
            }
        }
        Some("string") => {
            let s = value.as_str().context("Expected string")?;
            ensure!(
                s.len() as u64 >= schema["minLength"].as_u64().unwrap_or(0),
                "Invalid string length"
            );
            if let Some(choices) = schema["enum"].as_array() {
                ensure!(choices.contains(value), "Invalid choice");
            }
        }
        Some("boolean") => ensure!(value.is_boolean(), "Expected boolean"),
        Some("number" | "integer") => {
            let n = value.as_f64().context("Expected number")?;
            ensure!(
                n >= schema["minimum"].as_f64().unwrap_or(f64::NEG_INFINITY)
                    && n > schema["exclusiveMinimum"]
                        .as_f64()
                        .unwrap_or(f64::NEG_INFINITY)
                    && n <= schema["maximum"].as_f64().unwrap_or(f64::INFINITY),
                "Number out of range"
            );
            if schema["type"] == "integer" {
                ensure!(n.fract() == 0.0, "Expected integer");
            }
            if n.fract() == 0.0 {
                *value = json!(n as u64);
            }
        }
        _ => bail!("Unsupported schema"),
    }
    Ok(())
}

#[test]
fn normalize_nested_and_reject_invalid_bounds() {
    let valid = json!({"workspaceId":"w","reads":[{"path":"p","limit":1}]});
    assert_eq!(
        validate(
            "multi_read",
            json!({"workspaceId":"w","extra":false,"reads":[{"path":"p","limit":1.0,"unknown":0}]})
        )
        .unwrap(),
        valid
    );
    for args in [
        json!({"reads":[]}),
        json!({"workspaceId":"w","reads":[{"path":"p","limit":0}]}),
        json!({"workspaceId":"w","reads":[{"path":"p"}],"maxTotalBytes":10000001}),
    ] {
        assert!(validate("multi_read", args).is_err());
    }
}

#[test]
fn report_all_missing_arguments_in_contract_order() {
    assert_eq!(
        validate("read_file", json!({})).unwrap_err().to_string(),
        "workspaceId: Invalid input: expected string, received undefined, path: Invalid input: expected string, received undefined"
    );
}
