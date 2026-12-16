//! The workspace card: its `ui://` resource and the built files it loads.

use std::{borrow::Cow, path::PathBuf, sync::Arc};

use anyhow::{Context, Result};
use axum::{
    Router,
    extract::Request,
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::IntoResponse,
};
use mcp_kit::widget::{MIME_TYPE, WidgetAssets};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const ASSETS_PATH: &str = "/mcp-app-assets";
const ENTRY: &str = "workspace-app.html";
const URI_PREFIX: &str = "ui://devspace/workspace-app-";

#[derive(rust_embed::Embed)]
#[folder = "../../dist/ui"]
// Lets the crate compile where the card is not built. Starting the server still needs it.
#[allow_missing = true]
struct Built;

/// Where the built card files come from.
#[derive(Clone)]
enum Files {
    Embedded,
    /// A build folder read on every request, for work on the card itself.
    Folder(PathBuf),
}

impl Files {
    fn get(&self, path: &str) -> Option<Cow<'static, [u8]>> {
        match self {
            Self::Embedded => Built::get(path).map(|file| file.data),
            Self::Folder(root) => {
                let root = root.canonicalize().ok()?;
                let file = root.join(path).canonicalize().ok()?;
                let bytes = file
                    .starts_with(&root)
                    .then(|| std::fs::read(file).ok())??;
                Some(Cow::Owned(bytes))
            }
        }
    }
}

/// The entry files of one build.
struct Entry {
    script: String,
    styles: Vec<String>,
}

impl Entry {
    fn read(files: &Files) -> Result<Self> {
        let manifest = files.get(".vite/manifest.json").context(
            "The workspace card is not built. Run `bun run build:app`, then build again.",
        )?;
        let manifest: Value = serde_json::from_slice(&manifest)?;
        let entry = &manifest[ENTRY];

        Ok(Self {
            script: entry["file"]
                .as_str()
                .with_context(|| format!("Missing {ENTRY} in UI manifest."))?
                .to_owned(),
            styles: serde_json::from_value(entry["css"].clone()).unwrap_or_default(),
        })
    }
}

pub struct Widget {
    files: Files,
    origin: String,
    entry: Entry,
}

impl Widget {
    /// Loads the card built into this binary, or the one in `folder`.
    pub fn load(public_base_url: &str, folder: Option<PathBuf>) -> Result<Self> {
        let files = folder.map_or(Files::Embedded, Files::Folder);

        Ok(Self {
            entry: Entry::read(&files)?,
            files,
            origin: public_base_url.to_owned(),
        })
    }

    fn entry_files(&self) -> impl Iterator<Item = &String> {
        std::iter::once(&self.entry.script).chain(&self.entry.styles)
    }

    /// The address of this build's card. It changes with every build, because
    /// hosts cache the card by address.
    pub fn uri(&self) -> String {
        let files = json!(self.entry_files().collect::<Vec<_>>()).to_string();
        let digest = Sha256::digest(files);
        let hex: String = digest[..6]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        format!("{URI_PREFIX}{hex}.html")
    }

    pub fn resource(&self) -> Value {
        json!({
            "uri": self.uri(),
            "name": "DevSpace Workspace Card",
            "description": "Interactive card for DevSpace workspace activity and file diffs.",
            "mimeType": MIME_TYPE,
            "_meta": self.meta(),
        })
    }

    pub fn template(&self) -> Value {
        json!({
            "uriTemplate": format!("{URI_PREFIX}{{build}}.html"),
            "name": "DevSpace Workspace Card (earlier builds)",
            "description": "The workspace card under the address of an earlier widget build.",
            "mimeType": MIME_TYPE,
            "_meta": self.meta(),
        })
    }

    /// The contents of any build's address. A host keeps old addresses until
    /// its owner refreshes the connector, so they all answer with this build.
    pub fn read(&self, uri: &str) -> Option<Value> {
        let build = uri.strip_prefix(URI_PREFIX)?.strip_suffix(".html")?;
        let is_build = build.len() == 12
            && build
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
        is_build.then(|| {
            json!({
                "uri": uri,
                "mimeType": MIME_TYPE,
                "text": self.html(),
                "_meta": self.meta(),
            })
        })
    }

    /// MCP Apps and ChatGPT name the same policy differently.
    fn meta(&self) -> Value {
        let origin = [&self.origin];
        json!({
            "ui": {"csp": {"resourceDomains": origin, "connectDomains": origin}},
            "openai/widgetCSP": {"resource_domains": origin, "connect_domains": origin},
        })
    }

    fn html(&self) -> String {
        let base = format!("{}{ASSETS_PATH}", self.origin);
        // A folder may hold a newer build than the one the server started with.
        let newest = Entry::read(&self.files);
        let entry = newest.as_ref().unwrap_or(&self.entry);
        let styles = entry
            .styles
            .iter()
            .map(|file| {
                format!("    <link rel=\"stylesheet\" crossorigin href=\"{base}/{file}\" />")
            })
            .collect::<Vec<_>>()
            .join("\n");

        format!(
            r#"<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DevSpace Workspace</title>
    <script type="module" crossorigin src="{base}/{script}"></script>
{styles}
  </head>
  <body>
    <main id="app" class="shell">
      <section class="empty">Waiting for a tool result.</section>
    </main>
  </body>
</html>"#,
            script = entry.script
        )
    }

    /// Serves the built files, readable from any origin because hosts load the
    /// card inside their own sandboxed page.
    pub fn routes(&self) -> Router {
        let files = self.files.clone();
        let policy: Arc<str> = content_security_policy(&self.origin, false).into();

        WidgetAssets::new(
            // The manifest describes the build and is nobody's business.
            move |path: &str| (!path.starts_with('.')).then(|| files.get(path))?,
            self.entry_files(),
        )
        .router(ASSETS_PATH)
        .layer(middleware::from_fn(move |request: Request, next: Next| {
            let policy = policy.clone();
            async move {
                let mut response = if request.method() == Method::OPTIONS {
                    StatusCode::NO_CONTENT.into_response()
                } else {
                    next.run(request).await
                };
                asset_headers(&policy, response.headers_mut());
                response
            }
        }))
    }
}

fn asset_headers(policy: &str, headers: &mut HeaderMap) {
    let fixed = [
        (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS"),
        (header::ACCESS_CONTROL_ALLOW_HEADERS, "Content-Type, Range"),
    ];
    for (name, value) in fixed {
        headers.insert(name, HeaderValue::from_static(value));
    }
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("cross-origin"),
    );
    if let Ok(policy) = HeaderValue::from_str(policy) {
        headers.insert(header::CONTENT_SECURITY_POLICY, policy);
    }
}

/// The policy for every response. Only the card's own files may be framed.
pub fn content_security_policy(origin: &str, forbid_frames: bool) -> String {
    let frames = if forbid_frames {
        "frame-ancestors 'none'; "
    } else {
        ""
    };
    format!(
        "default-src 'none'; base-uri 'self'; form-action *; {frames}object-src 'none'; \
         script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: {origin}; font-src 'self' data: {origin}; \
         connect-src 'self' {origin}; media-src 'self' {origin}; worker-src 'none'; frame-src 'none'"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn widget(dir: &tempfile::TempDir) -> Widget {
        std::fs::create_dir_all(dir.path().join(".vite")).unwrap();
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();
        let manifest = json!({ENTRY: {
            "file": "assets/workspace-app-ABCD1234.js",
            "css": ["assets/workspace-app-EFGH5678.css"],
        }});
        std::fs::write(dir.path().join(".vite/manifest.json"), manifest.to_string()).unwrap();
        Widget::load("https://devspace.example.com", Some(dir.path().to_owned())).unwrap()
    }

    #[test]
    fn the_address_matches_the_typescript_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        // sha256 of ["assets/workspace-app-ABCD1234.js","assets/workspace-app-EFGH5678.css"].
        assert_eq!(
            widget(&dir).uri(),
            "ui://devspace/workspace-app-d308d4dcce7b.html"
        );
    }

    #[test]
    fn any_build_address_reads_the_current_card() {
        let dir = tempfile::tempdir().unwrap();
        let widget = widget(&dir);
        let old = "ui://devspace/workspace-app-0123456789ab.html";
        let contents = widget.read(old).unwrap();
        assert_eq!(contents["uri"], old);
        assert!(contents["text"].as_str().unwrap().contains(
            "https://devspace.example.com/mcp-app-assets/assets/workspace-app-ABCD1234.js"
        ));
        for other in [
            "ui://devspace/workspace-app.html",
            "ui://devspace/workspace-app-0123456789AB.html",
            "ui://other/workspace-app-0123456789ab.html",
        ] {
            assert!(widget.read(other).is_none(), "{other}");
        }
    }

    #[test]
    fn a_folder_build_never_serves_files_outside_it() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret"), "x").unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
        let files = Files::Folder(dir.path().to_owned());
        std::fs::write(dir.path().join("ok"), "x").unwrap();

        assert!(files.get("ok").is_some());
        assert!(files.get("link/secret").is_none());
        assert!(files.get("../secret").is_none());
    }
}
