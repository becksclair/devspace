//! Checks the arguments of bridged tools before they leave this server.
//!
//! The rules are those the TypeScript server enforced: types, required keys,
//! choices, bounds, lengths and patterns. Keywords it ignored, such as `not`
//! and `if`, are left to the program that owns the schema.

use regex::Regex;
use serde_json::{Map, Value, json};

/// The largest integer every JSON reader represents exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// States in a listed schema the integer limits that [`check`] enforces anyway.
pub fn list_integer_bounds(schema: &mut Value) {
    match schema {
        Value::Object(fields) => {
            if fields.get("type").is_some_and(|kind| kind == "integer") {
                let max = MAX_SAFE_INTEGER as i64;
                fields.entry("minimum").or_insert(json!(-max));
                fields.entry("maximum").or_insert(json!(max));
            }
            fields.values_mut().for_each(list_integer_bounds);
        }
        Value::Array(items) => items.iter_mut().for_each(list_integer_bounds),
        _ => {}
    }
}

/// Checks `args` against a tool's input schema and drops nested keys it excludes.
pub fn check(schema: &Value, args: Map<String, Value>) -> Result<Map<String, Value>, String> {
    let mut args = Value::Object(args);
    apply(schema, &mut args, "")?;
    match args {
        Value::Object(args) => Ok(args),
        _ => Err("arguments: Expected object".into()),
    }
}

/// Applies the first of `choices` that `value` fits.
fn apply_any(choices: impl Iterator<Item = Value>, value: &mut Value, at: &str) -> bool {
    for choice in choices {
        let mut attempt = value.clone();
        if apply(&choice, &mut attempt, at).is_ok() {
            *value = attempt;
            return true;
        }
    }
    false
}

fn apply(schema: &Value, value: &mut Value, at: &str) -> Result<(), String> {
    let fail = |expected: &str| {
        let at = if at.is_empty() { "arguments" } else { at };
        Err(format!("{at}: {expected}"))
    };

    if let Some(types) = schema["type"].as_array() {
        let choices = types.iter().map(|kind| {
            let mut choice = schema.clone();
            choice["type"] = kind.clone();
            choice
        });
        if apply_any(choices, value, at) {
            return Ok(());
        }
        let names: Vec<_> = types.iter().filter_map(Value::as_str).collect();
        return fail(&format!("Expected {}", names.join(" or ")));
    }
    for part in schema["allOf"].as_array().into_iter().flatten() {
        apply(part, value, at)?;
    }
    if let Some(expected) = schema.get("const")
        && value != expected
    {
        return fail(&format!("Expected {expected}"));
    }
    if let Some(choices) = schema["enum"].as_array()
        && !choices.contains(value)
    {
        let choices: Vec<_> = choices.iter().map(Value::to_string).collect();
        return fail(&format!("Expected one of {}", choices.join(", ")));
    }

    let properties = schema["properties"].as_object();
    let kind = schema["type"].as_str();
    match kind.or(properties.map(|_| "object")) {
        Some("object") => {
            let Some(object) = value.as_object_mut() else {
                return fail("Expected object");
            };
            for key in schema["required"].as_array().into_iter().flatten() {
                if let Some(key) = key.as_str()
                    && !object.contains_key(key)
                {
                    return fail(&format!("Missing {key}"));
                }
            }

            let none = Map::new();
            let properties = properties.unwrap_or(&none);
            for (key, value) in object.iter_mut() {
                if let Some(schema) = properties.get(key) {
                    let at = if at.is_empty() {
                        key.clone()
                    } else {
                        format!("{at}.{key}")
                    };
                    apply(schema, value, &at)?;
                }
            }
            if schema["additionalProperties"] == false {
                object.retain(|key, _| properties.contains_key(key));
            }
            // Alternatives beside listed properties only combine them further.
            if !properties.is_empty() {
                return Ok(());
            }
        }
        Some("array") => {
            let Some(items) = value.as_array_mut() else {
                return fail("Expected array");
            };
            let count = items.len() as f64;
            if below(&schema["minItems"], count) || above(&schema["maxItems"], count) {
                return fail("Wrong number of items");
            }
            for (index, item) in items.iter_mut().enumerate() {
                apply(&schema["items"], item, &format!("{at}[{index}]"))?;
            }
        }
        Some("string") => {
            let Some(text) = value.as_str() else {
                return fail("Expected string");
            };
            let length = text.encode_utf16().count() as f64;
            if below(&schema["minLength"], length) || above(&schema["maxLength"], length) {
                return fail("Wrong length");
            }
            let pattern = schema["pattern"].as_str();
            // Its owner checks any pattern that only other engines understand.
            if pattern
                .and_then(|pattern| Regex::new(pattern).ok())
                .is_some_and(|pattern| !pattern.is_match(text))
            {
                return fail("Wrong format");
            }
        }
        Some(kind @ ("number" | "integer")) => {
            let Some(number) = value.as_f64() else {
                return fail(&format!("Expected {kind}"));
            };
            let safe = number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER;
            if kind == "integer" && !safe {
                return fail("Expected integer");
            }
            if below(&schema["minimum"], number) || above(&schema["maximum"], number) {
                return fail("Number out of range");
            }
            // 1.0 is an integer in JSON, but not to every reader.
            if safe && value.is_f64() {
                *value = json!(number as i64);
            }
        }
        Some("boolean") if !value.is_boolean() => return fail("Expected boolean"),
        Some("null") if !value.is_null() => return fail("Expected null"),
        _ => {}
    }

    for keyword in ["anyOf", "oneOf"] {
        if let Some(choices) = schema[keyword]
            .as_array()
            .filter(|choices| !choices.is_empty())
            && !apply_any(choices.iter().cloned(), value, at)
        {
            return fail("Matches none of the accepted forms");
        }
    }
    Ok(())
}

fn below(limit: &Value, value: f64) -> bool {
    limit.as_f64().is_some_and(|limit| value < limit)
}

fn above(limit: &Value, value: f64) -> bool {
    limit.as_f64().is_some_and(|limit| value > limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(schema: Value, args: Value) -> Result<Value, String> {
        let Value::Object(args) = args else {
            panic!("arguments are an object");
        };
        check(&schema, args).map(Value::Object)
    }

    #[test]
    fn refuses_what_the_schema_excludes() {
        let schema = json!({
            "type": "object",
            "properties": {
                "surface": {"type": "string", "enum": ["phone", "browser"]},
                "resource": {"type": "string", "minLength": 2, "pattern": "^[a-z]+$"},
                "limit": {"type": "integer", "minimum": 1},
                "urls": {"type": "array", "items": {"type": "string"}, "maxItems": 2},
                "full": {"type": ["boolean", "null"]},
                "point": {"type": "object", "properties": {"x": {"type": "number"}}, "required": ["x"]},
            },
            "required": ["surface"],
        });
        for (args, error) in [
            (json!({}), "arguments: Missing surface"),
            (
                json!({"surface": "bogus"}),
                r#"surface: Expected one of "phone", "browser""#,
            ),
            (
                json!({"surface": "phone", "limit": 0}),
                "limit: Number out of range",
            ),
            (
                json!({"surface": "phone", "limit": 9_007_199_254_740_992_u64}),
                "limit: Expected integer",
            ),
            (
                json!({"surface": "phone", "limit": 1.5}),
                "limit: Expected integer",
            ),
            (
                json!({"surface": "phone", "limit": "1"}),
                "limit: Expected integer",
            ),
            (
                json!({"surface": "phone", "urls": [22]}),
                "urls[0]: Expected string",
            ),
            (
                json!({"surface": "phone", "urls": ["a", "b", "c"]}),
                "urls: Wrong number of items",
            ),
            (
                json!({"surface": "phone", "full": "yes"}),
                "full: Expected boolean or null",
            ),
            (json!({"surface": "phone", "point": {}}), "point: Missing x"),
            (
                json!({"surface": "phone", "point": {"x": "1"}}),
                "point.x: Expected number",
            ),
            (
                json!({"surface": "phone", "resource": "a"}),
                "resource: Wrong length",
            ),
            (
                json!({"surface": "phone", "resource": "A1"}),
                "resource: Wrong format",
            ),
        ] {
            assert_eq!(run(schema.clone(), args), Err(error.into()));
        }
    }

    #[test]
    fn keeps_unlisted_keys_unless_the_schema_excludes_them() {
        let schema = json!({
            "type": "object",
            "properties": {
                "point": {"type": "object", "properties": {"x": {"type": "integer"}}},
                "strict": {"type": "object", "properties": {"a": {}}, "additionalProperties": false},
                "any": {"description": "Anything"},
            },
        });
        let args = json!({
            "point": {"x": 2.0, "space": "screen"},
            "strict": {"a": null, "b": 1},
            "any": [1],
            "invented": true,
        });
        let expected = json!({"point": {"x": 2, "space": "screen"}, "strict": {"a": null}, "any": [1], "invented": true});
        let checked = run(schema, args).unwrap();
        assert_eq!(checked.to_string(), expected.to_string());

        let open = json!({"type": "object"});
        assert_eq!(run(open, json!({"x": 1})), Ok(json!({"x": 1})));
    }

    #[test]
    fn listed_integers_state_their_limits() {
        let mut schema = json!({"properties": {
            "limit": {"type": "integer", "minimum": 1},
            "type": {"items": {"type": "integer", "maximum": 5}},
            "x": {"type": "number"},
        }});
        list_integer_bounds(&mut schema);
        let max = 9_007_199_254_740_991_i64;
        assert_eq!(
            schema["properties"],
            json!({
                "limit": {"type": "integer", "minimum": 1, "maximum": max},
                "type": {"items": {"type": "integer", "minimum": -max, "maximum": 5}},
                "x": {"type": "number"},
            })
        );
    }

    #[test]
    fn unions_accept_any_of_their_forms() {
        let schema = json!({
            "type": "object",
            "properties": {"target": {"anyOf": [
                {"type": "string"},
                {"type": "object", "properties": {"kind": {"const": "tab"}}, "required": ["kind"]},
            ]}},
            "not": {"required": ["other"]},
        });
        for target in [json!("a"), json!({"kind": "tab"})] {
            assert!(run(schema.clone(), json!({"target": target})).is_ok());
        }
        for target in [json!(1), json!({"kind": "window"}), json!({})] {
            assert!(run(schema.clone(), json!({"target": target})).is_err());
        }
    }
}
