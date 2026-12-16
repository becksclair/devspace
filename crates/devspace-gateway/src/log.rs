//! One line per event on stdout, or stderr for warnings and errors. Names and
//! fields match the TypeScript server, so existing log queries keep working.

use std::{
    fmt,
    io::{Write, stderr, stdout},
};

use serde_json::{Map, Value, json};
use tracing::{
    Event, Level as TracingLevel, Subscriber,
    field::{Field, Visit},
};
use tracing_subscriber::{Layer, layer::Context, prelude::*};

use crate::{
    now_iso,
    settings::{Level, LogSettings},
};

#[derive(Clone, Copy, Debug)]
pub struct Log(LogSettings);

impl Log {
    pub fn new(settings: LogSettings) -> Self {
        Self(settings)
    }

    pub fn settings(&self) -> &LogSettings {
        &self.0
    }

    pub fn error(&self, event: &str, fields: Value) {
        self.write(Level::Error, event, fields);
    }

    pub fn warn(&self, event: &str, fields: Value) {
        self.write(Level::Warn, event, fields);
    }

    pub fn info(&self, event: &str, fields: Value) {
        self.write(Level::Info, event, fields);
    }

    pub fn debug(&self, event: &str, fields: Value) {
        self.write(Level::Debug, event, fields);
    }

    /// `fields` is an object. Null fields are left out.
    fn write(&self, level: Level, event: &str, fields: Value) {
        if self.0.level < level {
            return;
        }
        let Value::Object(mut fields) = fields else {
            return;
        };
        fields.retain(|_, value| !value.is_null());
        let line = if self.0.pretty {
            pretty(level, event, &fields)
        } else {
            let mut line = json!({"ts": now_iso(), "level": level.name(), "event": event});
            for (key, value) in fields {
                line[key] = value;
            }
            line.to_string()
        };

        // Nobody may be reading. That must not stop the server.
        let _ = if level <= Level::Warn {
            writeln!(stderr(), "{line}")
        } else {
            writeln!(stdout(), "{line}")
        };
    }

    /// Sends the library crates' own tracing events through this log.
    pub fn install(self) {
        // A test process may already have one.
        let _ = tracing_subscriber::registry()
            .with(Forward(self))
            .try_init();
    }
}

impl Level {
    fn name(self) -> &'static str {
        match self {
            Self::Silent => "silent",
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
            Self::Debug => "debug",
        }
    }
}

fn pretty(level: Level, event: &str, fields: &Map<String, Value>) -> String {
    let fields: String = fields
        .iter()
        .map(|(key, value)| format!(" {key}={value}"))
        .collect();
    format!(
        "{} {} {event}{fields}",
        now_iso(),
        level.name().to_uppercase()
    )
}

struct Forward(Log);

impl<S: Subscriber> Layer<S> for Forward {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        let source = event.metadata();
        let ours =
            source.target().starts_with("devspace_") || source.target().starts_with("mcp_kit");
        let level = match *source.level() {
            TracingLevel::ERROR => Level::Error,
            TracingLevel::WARN => Level::Warn,
            TracingLevel::INFO if ours => Level::Info,
            TracingLevel::DEBUG if ours => Level::Debug,
            _ => return,
        };
        let mut fields = Fields::default();
        event.record(&mut fields);
        // This server writes its own, fuller request line.
        if fields.message == "http request" {
            return;
        }
        self.0.write(level, &fields.message, fields.rest.into());
    }
}

#[derive(Default)]
struct Fields {
    message: String,
    rest: Map<String, Value>,
}

impl Fields {
    fn put(&mut self, field: &Field, value: Value) {
        if field.name() == "message" {
            self.message = value.as_str().unwrap_or_default().to_owned();
        } else {
            self.rest.insert(field.name().to_owned(), value);
        }
    }
}

impl Visit for Fields {
    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.put(field, json!(format!("{value:?}")));
    }

    fn record_str(&mut self, field: &Field, value: &str) {
        self.put(field, json!(value));
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.put(field, json!(value));
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.put(field, json!(value));
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.put(field, json!(value));
    }
}
