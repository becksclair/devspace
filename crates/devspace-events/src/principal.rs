use std::{fmt, sync::Arc};

use mcp_kit::{
    BoxFuture,
    auth::{AuthContext, GrantStatus, GrantStatusClient},
};

/// `client_id` prefix of a caller admitted by a static API key.
pub const STATIC_KEY_CLIENT_PREFIX: &str = "static-key:";
/// `token_id` prefix of a caller admitted by a grant of DevSpace's former embedded issuer.
pub const LEGACY_CHAIN_TOKEN_PREFIX: &str = "devspace-legacy-chain:";

pub(crate) const UNBOUND_REFUSAL: &str = "This OAuth grant predates revocation tracking, so DevSpace cannot stop its webhooks when access ends. Reconnect DevSpace to authorize again, then subscribe.";

/// The authenticated caller that owns subscriptions, inbox cursors and self-actions. Derive it from
/// each request's token: an MCP session is not bound to one.
#[derive(Clone, PartialEq, Eq, Hash)]
pub enum Principal {
    StaticKey {
        key_id: String,
    },
    /// A grant chain of the embedded issuer. Its id is never sent to another issuer.
    LegacyChain {
        chain_id: String,
    },
    Grant {
        issuer: String,
        grant_id: String,
    },
    /// No revocable authorization to check, so it cannot subscribe.
    Unbound {
        client_id: String,
    },
}

impl Principal {
    /// `issuer` is the issuer whose tokens the gateway verifies. A grant id means nothing without it.
    #[must_use]
    pub fn from_auth(auth: &AuthContext, issuer: &str) -> Self {
        if let Some(grant_id) = &auth.grant_id {
            return Self::Grant {
                issuer: issuer.to_owned(),
                grant_id: grant_id.clone(),
            };
        }

        let client_id = auth.client_id.as_deref().unwrap_or_default();
        let chain_id = auth
            .token_id
            .as_deref()
            .and_then(|id| id.strip_prefix(LEGACY_CHAIN_TOKEN_PREFIX));
        if let Some(chain_id) = chain_id.filter(|id| !id.is_empty()) {
            return Self::LegacyChain {
                chain_id: chain_id.to_owned(),
            };
        }

        match client_id.strip_prefix(STATIC_KEY_CLIENT_PREFIX) {
            Some(key_id) if !key_id.is_empty() => Self::StaticKey {
                key_id: key_id.to_owned(),
            },
            _ => Self::Unbound {
                client_id: client_id.to_owned(),
            },
        }
    }

    /// The stored scope of this caller's rows. Existing keys keep their exact spelling.
    #[must_use]
    pub fn key(&self) -> String {
        match self {
            Self::StaticKey { key_id } => format!("key:{key_id}"),
            Self::LegacyChain { chain_id } => format!("oauth:{chain_id}"),
            Self::Grant { issuer, grant_id } => {
                format!("grant:{}", serde_json::json!([issuer, grant_id]))
            }
            Self::Unbound { client_id } => format!("client:{client_id}"),
        }
    }
}

impl fmt::Debug for Principal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::StaticKey { .. } => "StaticKey(..)",
            Self::LegacyChain { .. } => "LegacyChain(..)",
            Self::Grant { .. } => "Grant(..)",
            Self::Unbound { .. } => "Unbound(..)",
        })
    }
}

/// Whether an owner's authorization still holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Liveness {
    Active,
    /// Definitively ended. The owner's subscriptions are deleted.
    Inactive,
    /// The check gave no answer. Subscriptions are kept and nothing is sent.
    Unknown,
}

/// Checks the credentials DevSpace holds itself. Any failed lookup is [`Liveness::Unknown`].
pub trait LocalCredentials: Send + Sync + 'static {
    fn static_key<'a>(&'a self, key_id: &'a str) -> BoxFuture<'a, Liveness>;
    fn legacy_chain<'a>(&'a self, chain_id: &'a str) -> BoxFuture<'a, Liveness>;
}

pub(crate) struct Authority {
    pub issuer: String,
    pub local: Arc<dyn LocalCredentials>,
    pub grants: Option<GrantStatusClient>,
}

impl Authority {
    pub async fn check(&self, owner: &Principal) -> Liveness {
        match owner {
            Principal::StaticKey { key_id } => self.local.static_key(key_id).await,
            Principal::LegacyChain { chain_id } => self.local.legacy_chain(chain_id).await,
            Principal::Grant { issuer, grant_id } if *issuer == self.issuer => {
                let Some(grants) = &self.grants else {
                    return Liveness::Unknown;
                };

                match grants.check(grant_id).await {
                    Ok(GrantStatus::Active) => Liveness::Active,
                    Ok(GrantStatus::Inactive) => Liveness::Inactive,
                    Err(error) => {
                        tracing::warn!(%error, "t3_grant_status_unknown");
                        Liveness::Unknown
                    }
                }
            }
            // Another issuer's answer about this grant would not be about this grant.
            Principal::Grant { .. } | Principal::Unbound { .. } => Liveness::Unknown,
        }
    }
}

#[cfg(test)]
mod tests;
