//! Who may call `/mcp`: Sky Auth grants, static keys, and the grants that the
//! TypeScript server issued before Sky Auth took over.

use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
};

use anyhow::{Context, Result, ensure};
use axum::{
    Json,
    extract::{ConnectInfo, Request},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use devspace_events::{
    LEGACY_CHAIN_TOKEN_PREFIX, Liveness, LocalCredentials, STATIC_KEY_CLIENT_PREFIX,
};
use devspace_legacy_auth::{GrantStatus, LegacyAuth};
use mcp_kit::{
    BoxFuture,
    auth::{AuthContext, AuthError, GrantStatusClient, GrantStatusConfig, TokenVerifier},
};
use serde_json::json;

use crate::{
    settings::{GRANT_STATUS_SECRET_FILE, Settings, TrustProxy},
    static_keys::{self, StaticKeys},
};

/// Sends each token to the one authority its shape belongs to, so no
/// authority's outage or rejection is ever retried against another.
pub struct Verifier<I> {
    pub issuer: I,
    pub keys: Arc<StaticKeys>,
    pub legacy: Option<LegacyAuth>,
    pub resource: String,
}

impl<I: TokenVerifier> TokenVerifier for Verifier<I> {
    fn verify<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<AuthContext, AuthError>> {
        Box::pin(async move {
            if token.starts_with(static_keys::PREFIX) {
                return self.static_key(token);
            }
            // Sky Auth's tokens are JWTs. The old server's are one opaque word.
            if token.contains('.') {
                let caller = self.issuer.verify(token).await?;
                let forged = caller
                    .client_id
                    .as_deref()
                    .is_some_and(|id| id.starts_with(STATIC_KEY_CLIENT_PREFIX))
                    || caller
                        .token_id
                        .as_deref()
                        .is_some_and(|id| id.starts_with(LEGACY_CHAIN_TOKEN_PREFIX));
                return if forged {
                    Err(AuthError::InvalidToken("reserved identity".into()))
                } else {
                    Ok(caller)
                };
            }
            match &self.legacy {
                Some(legacy) => legacy.verify(token).await,
                None => Err(AuthError::InvalidToken("unknown token".into())),
            }
        })
    }
}

impl<I> Verifier<I> {
    fn static_key(&self, token: &str) -> Result<AuthContext, AuthError> {
        let key = self
            .keys
            .find(token)
            .map_err(|_| AuthError::Unavailable("key store".into()))?;
        let key = key
            .filter(|key| !key.is_expired() && key.resource == self.resource)
            .ok_or_else(|| AuthError::InvalidToken("unknown or expired key".into()))?;

        Ok(AuthContext {
            subject: key.subject,
            client_id: Some(format!("{STATIC_KEY_CLIENT_PREFIX}{}", key.key_id)),
            scopes: key.scopes,
            audience: vec![key.resource],
            expires_at: Some(key.expires_at),
            ..AuthContext::default()
        })
    }
}

/// Tells the event pipeline whether a key or an old grant is still good.
pub struct Local {
    pub keys: Arc<StaticKeys>,
    pub legacy: Option<LegacyAuth>,
}

impl LocalCredentials for Local {
    fn static_key<'a>(&'a self, key_id: &'a str) -> BoxFuture<'a, Liveness> {
        Box::pin(async move {
            match self.keys.get(key_id) {
                Ok(Some(key)) if !key.is_expired() => Liveness::Active,
                Ok(_) => Liveness::Inactive,
                Err(_) => Liveness::Unknown,
            }
        })
    }

    fn legacy_chain<'a>(&'a self, chain_id: &'a str) -> BoxFuture<'a, Liveness> {
        Box::pin(async move {
            // Without its store nothing is known about an old grant, so nothing is deleted.
            let Some(legacy) = &self.legacy else {
                return Liveness::Unknown;
            };
            match legacy.grant_status(chain_id).await {
                GrantStatus::Active => Liveness::Active,
                GrantStatus::Inactive => Liveness::Inactive,
                GrantStatus::Unknown => Liveness::Unknown,
            }
        })
    }
}

/// The client that asks Sky Auth whether a grant is still active, if this
/// installation has the credential for it.
pub fn grant_status(
    settings: &Settings,
    secret_file: Option<String>,
) -> Result<Option<GrantStatusClient>> {
    let Some(path) = secret_file.filter(|path| !path.is_empty()) else {
        return Ok(None);
    };
    let secret = read_secret(&path).with_context(|| {
        format!("{GRANT_STATUS_SECRET_FILE} does not name a usable secret file")
    })?;
    let config = GrantStatusConfig::new(&settings.issuer, settings.resource(), secret);
    Ok(Some(GrantStatusClient::new(config)?))
}

/// Errors never repeat the path or the content.
fn read_secret(path: &str) -> Result<String> {
    let path = std::path::Path::new(path);
    ensure!(path.is_absolute(), "The path must be absolute");
    let file = std::fs::metadata(path).map_err(|error| anyhow::anyhow!("{}", error.kind()))?;
    ensure!(file.is_file(), "It must be a regular file");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            file.permissions().mode() & 0o077 == 0,
            "Only its owner may have access"
        );
    }
    let secret =
        std::fs::read_to_string(path).map_err(|error| anyhow::anyhow!("{}", error.kind()))?;
    let secret = secret.trim();
    ensure!(!secret.is_empty(), "It is empty");
    Ok(secret.to_owned())
}

const METADATA_PATH: &str = "/.well-known/oauth-protected-resource/mcp";
/// Selects the old issuer's metadata on the standard path.
const LEGACY_QUERY: &str = "issuer=devspace";

/// Keeps clients of the old issuer refreshing there.
///
/// A client learns where to refresh from the 401's `resource_metadata`. The
/// standard document names Sky Auth, which cannot refresh an old grant, so a
/// rejected token that still has a live old grant is pointed at a second
/// document that names the old issuer.
#[derive(Clone)]
pub struct LegacyDiscovery {
    auth: LegacyAuth,
    origin: String,
    metadata: serde_json::Value,
}

impl LegacyDiscovery {
    pub fn new(auth: LegacyAuth, settings: &Settings) -> Self {
        let origin = settings.public_base_url.clone();
        Self {
            auth,
            metadata: json!({
                "resource": settings.resource(),
                "authorization_servers": [format!("{origin}/")],
                "bearer_methods_supported": ["header"],
                "scopes_supported": settings.scopes,
                "resource_name": "DevSpace",
            }),
            origin,
        }
    }

    /// The old issuer's metadata, if this request asks for it.
    pub fn metadata(&self, request: &Request) -> Option<Response> {
        let uri = request.uri();
        (uri.path() == METADATA_PATH && uri.query() == Some(LEGACY_QUERY)).then(|| {
            (
                [(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")],
                Json(self.metadata.clone()),
            )
                .into_response()
        })
    }

    pub async fn redirect(&self, token: String, mut response: Response) -> Response {
        let auth = self.auth.clone();
        let local = tokio::task::spawn_blocking(move || auth.can_refresh_locally(&token)).await;
        match local {
            Ok(Ok(true)) => {
                let challenge = format!(
                    "Bearer resource_metadata=\"{}{METADATA_PATH}?{LEGACY_QUERY}\", error=\"invalid_token\"",
                    self.origin
                );
                if let Ok(challenge) = HeaderValue::from_str(&challenge) {
                    response
                        .headers_mut()
                        .insert(header::WWW_AUTHENTICATE, challenge);
                }
                response
            }
            Ok(Ok(false)) => response,
            // Guessing could send an old client to Sky Auth for good. Let it retry.
            _ => (
                StatusCode::SERVICE_UNAVAILABLE,
                [(header::RETRY_AFTER, "5")],
                Json(json!({"error": "temporarily_unavailable"})),
            )
                .into_response(),
        }
    }
}

/// The bearer token of a request, if it has one.
pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    let (scheme, token) = headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then_some(token)
}

/// The caller's address, as far as the configured proxies can be believed.
pub fn client_ip(trust: TrustProxy, request: &Request) -> Option<IpAddr> {
    let ConnectInfo(peer) = request.extensions().get::<ConnectInfo<SocketAddr>>()?;
    let peer = peer.ip().to_canonical();

    let forwarded = request
        .headers()
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|hop| hop.trim().parse().ok())
        .collect::<Vec<Option<IpAddr>>>();

    match trust {
        TrustProxy::No => Some(peer),
        TrustProxy::OneHop => Some(forwarded.last().copied().flatten().unwrap_or(peer)),
        TrustProxy::Loopback => {
            let mut client = peer;
            for hop in forwarded.into_iter().rev() {
                let Some(hop) = hop.filter(|_| client.is_loopback()) else {
                    break;
                };
                client = hop.to_canonical();
            }
            Some(client)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Issuer;

    impl TokenVerifier for Issuer {
        fn verify<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<AuthContext, AuthError>> {
            let mut parts = token.split('.');
            let caller = AuthContext {
                client_id: parts.next().map(str::to_owned),
                token_id: parts.next().map(str::to_owned),
                ..AuthContext::default()
            };
            Box::pin(async move { Ok(caller) })
        }
    }

    const RESOURCE: &str = "https://devspace.example.com/mcp";

    fn verifier(dir: &tempfile::TempDir) -> Verifier<Issuer> {
        Verifier {
            issuer: Issuer,
            keys: Arc::new(StaticKeys::open(dir.path()).unwrap()),
            legacy: None,
            resource: RESOURCE.into(),
        }
    }

    #[tokio::test]
    async fn static_keys_need_the_exact_resource() {
        let dir = tempfile::tempdir().unwrap();
        let verifier = verifier(&dir);
        let scopes = ["devspace".to_owned()];
        let mint = |resource| verifier.keys.mint(resource, &scopes, 60, None).unwrap();

        let (good, record) = mint(RESOURCE);
        let caller = verifier.verify(&good).await.unwrap();
        assert_eq!(
            caller.client_id.unwrap(),
            format!("static-key:{}", record.key_id)
        );
        let (other, _) = mint("https://other.example.com/mcp");
        assert!(matches!(
            verifier.verify(&other).await,
            Err(AuthError::InvalidToken(_))
        ));
    }

    #[tokio::test]
    async fn issuer_tokens_cannot_claim_local_identities() {
        let dir = tempfile::tempdir().unwrap();
        let verifier = verifier(&dir);
        assert!(verifier.verify("chatgpt.id.sig").await.is_ok());
        for forged in [
            "static-key:obsk_1.id.sig",
            "chatgpt.devspace-legacy-chain:1.sig",
        ] {
            assert!(verifier.verify(forged).await.is_err(), "{forged}");
        }
        // Never offered to the issuer.
        assert!(verifier.verify("opaque-old-token").await.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn secret_files_must_be_private_and_errors_hide_them() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("grant-status.secret");
        let name = path.to_str().unwrap();
        let mode = |mode| {
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        };

        std::fs::write(&path, "s3cret\n").unwrap();
        mode(0o600);
        assert_eq!(read_secret(name).unwrap(), "s3cret");
        mode(0o640);
        let error = format!("{:#}", read_secret(name).unwrap_err());
        assert!(
            !error.contains("s3cret") && !error.contains(name),
            "{error}"
        );
        mode(0o600);
        std::fs::write(&path, "\n").unwrap();
        assert!(read_secret(name).is_err());
        assert!(read_secret("relative").is_err());
        let missing = format!("{:#}", read_secret("/nowhere/secret").unwrap_err());
        assert!(!missing.contains("nowhere"), "{missing}");
    }

    #[test]
    fn forwarded_addresses_count_only_from_trusted_proxies() {
        let ip = |trust, peer: &str, forwarded: &str| {
            let mut request = Request::new(axum::body::Body::empty());
            request
                .headers_mut()
                .insert("x-forwarded-for", forwarded.parse().unwrap());
            let peer: IpAddr = peer.parse().unwrap();
            request
                .extensions_mut()
                .insert(ConnectInfo(SocketAddr::new(peer, 1)));
            client_ip(trust, &request).unwrap().to_string()
        };

        assert_eq!(
            ip(TrustProxy::Loopback, "127.0.0.1", "6.6.6.6, 1.2.3.4"),
            "1.2.3.4"
        );
        assert_eq!(
            ip(TrustProxy::Loopback, "127.0.0.1", "1.2.3.4, ::1"),
            "1.2.3.4"
        );
        assert_eq!(ip(TrustProxy::Loopback, "9.9.9.9", "1.2.3.4"), "9.9.9.9");
        assert_eq!(
            ip(TrustProxy::Loopback, "127.0.0.1", "garbage"),
            "127.0.0.1"
        );
        assert_eq!(
            ip(TrustProxy::OneHop, "9.9.9.9", "6.6.6.6, 1.2.3.4"),
            "1.2.3.4"
        );
        assert_eq!(ip(TrustProxy::No, "127.0.0.1", "1.2.3.4"), "127.0.0.1");
    }
}
