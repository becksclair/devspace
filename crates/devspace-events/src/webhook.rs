//! Signed webhook POSTs.

use std::{sync::Arc, time::Duration};

use base64::prelude::{BASE64_STANDARD, Engine};
use hmac::{Hmac, KeyInit, Mac};
use mcp_kit::{
    BoxFuture,
    events::{SUBSCRIPTION_ID_HEADER, WebhookSecret},
};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::time::timeout;
use url::Url;

use crate::target::{Refusal, TargetPolicy};

/// Most response bytes read from a callback. The rest is discarded.
const MAX_RESPONSE_BYTES: usize = 64 * 1024;

/// Why a signing secret is unusable, or `None` when it is fine. With `allow_raw`, a secret without
/// the `whsec_` prefix is a Stripe-style key.
pub(crate) fn secret_problem(secret: &str, allow_raw: bool) -> Option<&'static str> {
    if let Some(encoded) = secret.strip_prefix("whsec_") {
        if WebhookSecret::parse(secret).is_some() {
            return None;
        }

        return Some(match BASE64_STANDARD.decode(encoded) {
            Ok(key) if !key.is_empty() => "A whsec_ secret must decode to 24 to 64 bytes.",
            _ => "A whsec_ secret must be strict base64 after whsec_.",
        });
    }
    if !allow_raw {
        return Some("The secret must be a whsec_ Standard Webhooks secret.");
    }

    let printable = secret.bytes().all(|byte| byte.is_ascii_graphic());
    (!printable || !(32..=128).contains(&secret.len())).then_some(
        "A Stripe-Signature secret must be 32 to 128 printable characters without spaces, such as 64 hex characters.",
    )
}

pub(crate) struct Delivery<'a> {
    pub url: &'a str,
    pub secret: &'a str,
    pub subscription_id: &'a str,
    pub webhook_id: &'a str,
    pub timestamp: u64,
    pub body: &'a str,
}

impl Delivery<'_> {
    /// A `whsec_` secret signs Standard Webhooks. Any other secret is a raw key for
    /// `Stripe-Signature`.
    fn signature(&self) -> (&'static str, String) {
        if let Some(secret) = WebhookSecret::parse(self.secret) {
            let signature = mcp_kit::events::sign(
                &secret,
                self.webhook_id,
                self.timestamp,
                self.body.as_bytes(),
            );

            return ("webhook-signature", signature);
        }

        let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(self.secret.as_bytes())
            .expect("HMAC accepts keys of any length");
        mac.update(format!("{}.{}", self.timestamp, self.body).as_bytes());

        (
            "stripe-signature",
            format!(
                "t={},v1={}",
                self.timestamp,
                hex(&mac.finalize().into_bytes())
            ),
        )
    }
}

#[derive(Debug)]
pub(crate) enum PostError {
    Refused(Refusal),
    Failed,
}

pub(crate) struct Answer {
    pub status: u16,
    body: Vec<u8>,
}

/// Posts one signed delivery and answers its HTTP status.
pub(crate) trait Poster: Send + Sync + 'static {
    fn post<'a>(&'a self, delivery: Delivery<'a>) -> BoxFuture<'a, Result<u16, PostError>>;
}

/// POSTs over a fresh connection that can reach only the addresses the policy just checked.
#[derive(Clone)]
pub(crate) struct WebhookClient {
    pub policy: TargetPolicy,
    /// One deadline over DNS, connect and the response.
    pub timeout: Duration,
}

impl Poster for WebhookClient {
    fn post<'a>(&'a self, delivery: Delivery<'a>) -> BoxFuture<'a, Result<u16, PostError>> {
        Box::pin(async move { Ok(self.send(delivery).await?.status) })
    }
}

impl WebhookClient {
    async fn send(&self, delivery: Delivery<'_>) -> Result<Answer, PostError> {
        timeout(self.timeout, self.exchange(delivery))
            .await
            .map_err(|_| PostError::Failed)?
    }

    async fn exchange(&self, delivery: Delivery<'_>) -> Result<Answer, PostError> {
        let target =
            Url::parse(delivery.url).map_err(|_| PostError::Refused(Refusal::InvalidUrl))?;
        let addresses = self
            .policy
            .resolve(&target)
            .await
            .map_err(PostError::Refused)?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .dns_resolver(Arc::new(Pinned(addresses)))
            .user_agent("DevSpace-Webhooks/1")
            .build()
            .map_err(|_| PostError::Failed)?;
        let (signature_header, signature) = delivery.signature();

        let mut response = client
            .post(target)
            .header("content-type", "application/json")
            .header("webhook-id", delivery.webhook_id)
            .header("webhook-timestamp", delivery.timestamp)
            .header(SUBSCRIPTION_ID_HEADER, delivery.subscription_id)
            .header(signature_header, signature)
            .body(delivery.body.to_owned())
            .send()
            .await
            .map_err(|_| PostError::Failed)?;

        let mut body = Vec::new();
        while body.len() < MAX_RESPONSE_BYTES
            && let Some(chunk) = response.chunk().await.map_err(|_| PostError::Failed)?
        {
            let room = MAX_RESPONSE_BYTES - body.len();
            body.extend_from_slice(&chunk[..chunk.len().min(room)]);
        }

        Ok(Answer {
            status: response.status().as_u16(),
            body,
        })
    }

    /// The native `events/subscribe` handshake: the callback must echo a signed challenge.
    pub async fn verify(
        &self,
        url: &str,
        subscription_id: &str,
        secret: &str,
        now_ms: i64,
    ) -> Result<(), VerifyError> {
        let mut challenge = [0; 24];
        getrandom::fill(&mut challenge).map_err(|_| VerifyError::Unreachable)?;
        let challenge = hex(&challenge);
        let answer = self
            .send(Delivery {
                url,
                secret,
                subscription_id,
                webhook_id: &format!("msg_verification_{}", uuid::Uuid::new_v4()),
                timestamp: timestamp(now_ms),
                body: &json!({"type": "verification", "challenge": challenge}).to_string(),
            })
            .await
            .map_err(|error| match error {
                PostError::Refused(refusal) => VerifyError::Refused(refusal),
                PostError::Failed => VerifyError::Unreachable,
            })?;

        let echoed: Value = serde_json::from_slice(&answer.body).unwrap_or_default();
        if !(200..300).contains(&answer.status) || echoed["challenge"] != challenge.as_str() {
            return Err(VerifyError::Rejected(answer.status));
        }

        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum VerifyError {
    Refused(Refusal),
    Unreachable,
    Rejected(u16),
}

/// Answers every lookup with the checked addresses, so no second DNS query can move the socket.
struct Pinned(Vec<std::net::SocketAddr>);

impl Resolve for Pinned {
    fn resolve(&self, _name: Name) -> Resolving {
        let addresses: Addrs = Box::new(self.0.clone().into_iter());

        Box::pin(std::future::ready(Ok(addresses)))
    }
}

pub(crate) fn timestamp(now_ms: i64) -> u64 {
    u64::try_from(now_ms / 1000).unwrap_or_default()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use axum::{
        Router,
        body::Bytes,
        http::{HeaderMap, StatusCode},
        routing::post,
    };

    use super::*;
    use crate::testing::{HEX_SECRET as HEX, WHSEC, serve};

    fn delivery<'a>(url: &'a str, secret: &'a str) -> Delivery<'a> {
        Delivery {
            url,
            secret,
            subscription_id: "sub_1",
            webhook_id: "evt_1",
            timestamp: 1_700_000_000,
            body: r#"{"eventId":"evt_1","name":"watercooler.inbox_activity"}"#,
        }
    }

    fn client() -> WebhookClient {
        WebhookClient {
            policy: TargetPolicy::new("https://devspace.example.com", None)
                .unwrap()
                .allow_loopback(true),
            timeout: Duration::from_secs(2),
        }
    }

    /// The vectors asserted by `src/t3-events-webhooks.test.ts`.
    #[test]
    fn signs_the_typescript_golden_vectors() {
        assert_eq!(
            delivery("", WHSEC).signature(),
            (
                "webhook-signature",
                "v1,NXrISqY3OmwnmKCJLexOJKGbZwYtnPeGiizphH61lRw=".into()
            )
        );
        assert_eq!(
            delivery("", HEX).signature(),
            (
                "stripe-signature",
                "t=1700000000,v1=cec2757e0aa904089607bda3c97dce8b51adf379d79cf55145a4affb83d9d22d"
                    .into()
            )
        );
    }

    #[test]
    fn explains_unusable_secrets() {
        let long = format!("whsec_{}", BASE64_STANDARD.encode([0; 65]));
        for (secret, raw, problem) in [
            (HEX, false, "whsec_"),
            ("whsec_MDEy", true, "24 to 64 bytes"),
            (&long, true, "24 to 64 bytes"),
            (WHSEC.trim_end_matches('='), true, "strict base64"),
            ("whsec_MDEyMzQ1Njc4OWFi Y2RlZg==", true, "strict base64"),
            ("whsec_", true, "strict base64"),
            ("short", true, "32 to 128"),
            (
                "aaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbb",
                true,
                "32 to 128",
            ),
            (&"x".repeat(129), true, "32 to 128"),
        ] {
            let found = secret_problem(secret, raw).unwrap_or_default();
            assert!(found.contains(problem), "{secret}: {found}");
        }
        assert_eq!(secret_problem(WHSEC, false), None);
        assert_eq!(secret_problem(HEX, true), None);
    }

    #[tokio::test]
    async fn caps_the_answer_and_never_follows_a_redirect() {
        let origin = serve(
            Router::new()
                .route("/big", post(|| async { "z".repeat(200 * 1024) }))
                .route(
                    "/moved",
                    post(|| async { (StatusCode::FOUND, [("location", "/big")]) }),
                ),
        )
        .await;

        let big = client()
            .send(delivery(&format!("{origin}/big"), HEX))
            .await
            .unwrap();
        assert_eq!((big.status, big.body.len()), (200, MAX_RESPONSE_BYTES));

        let moved = client()
            .send(delivery(&format!("{origin}/moved"), HEX))
            .await;
        assert_eq!(moved.unwrap().status, 302);
    }

    #[tokio::test]
    async fn one_deadline_covers_the_exchange() {
        let origin = serve(Router::new().route("/", post(std::future::pending::<()>))).await;
        let client = WebhookClient {
            timeout: Duration::from_millis(100),
            ..client()
        };

        assert!(matches!(
            client.send(delivery(&origin, HEX)).await,
            Err(PostError::Failed)
        ));
    }

    /// The hostname resolves nowhere, so reaching the server proves the socket uses the checked
    /// answer and not a second lookup.
    #[tokio::test]
    async fn connects_only_to_the_checked_addresses() {
        let origin = serve(Router::new().route("/", post(|| async {}))).await;
        let url = origin.replace("127.0.0.1", "localhost");
        let pinned_to = |ip: &'static str| WebhookClient {
            policy: client().policy.with_resolver(Arc::new(move |_| {
                Box::pin(async move { Ok(vec![ip.parse().unwrap()]) })
            })),
            ..client()
        };

        let reached = pinned_to("127.0.0.1").send(delivery(&url, HEX)).await;
        assert_eq!(reached.unwrap().status, 200);
        assert!(matches!(
            pinned_to("::1").send(delivery(&url, HEX)).await,
            Err(PostError::Failed)
        ));
        assert!(matches!(
            pinned_to("10.0.0.5")
                .send(delivery("https://internal.example/hook", HEX))
                .await,
            Err(PostError::Refused(Refusal::NonGlobalAnswer))
        ));
    }

    #[tokio::test]
    async fn verification_needs_a_2xx_echo_of_a_signed_challenge() {
        type Seen = Arc<Mutex<Option<(HeaderMap, Bytes)>>>;
        let seen = Seen::default();
        let recorder = Arc::clone(&seen);
        let origin = serve(
            Router::new()
                .route(
                    "/echo",
                    post(async move |headers: HeaderMap, body: Bytes| {
                        *recorder.lock().unwrap() = Some((headers, body.clone()));
                        body
                    }),
                )
                .route("/wrong", post(|| async { r#"{"challenge":"wrong"}"# }))
                .route(
                    "/broken",
                    post(|body: Bytes| async { (StatusCode::INTERNAL_SERVER_ERROR, body) }),
                ),
        )
        .await;
        let verify = async |path: &str| {
            client()
                .verify(
                    &format!("{origin}{path}"),
                    "whk_echo",
                    WHSEC,
                    1_700_000_000_000,
                )
                .await
        };

        assert_eq!(verify("/echo").await, Ok(()));
        assert_eq!(verify("/wrong").await, Err(VerifyError::Rejected(200)));
        assert_eq!(verify("/broken").await, Err(VerifyError::Rejected(500)));

        let (headers, body) = seen.lock().unwrap().take().unwrap();
        let header = |name: &str| headers[name].to_str().unwrap();
        assert_eq!(header("x-mcp-subscription-id"), "whk_echo");
        assert!(mcp_kit::events::verify(
            &WebhookSecret::parse(WHSEC).unwrap(),
            header("webhook-id"),
            1_700_000_000,
            &body,
            header("webhook-signature"),
        ));
    }
}
