//! Push event requests that leave out the headers naming them.
//!
//! The kit finds these requests by `Mcp-Method` and `Mcp-Name`. The TypeScript
//! server read the body alone, so clients may omit either header. Such a
//! request goes past the kit's event handler, through sign-in and the size
//! limit, to the session handler. That fills both headers in from the body and
//! hands the request back, and the front door runs it once more from the start.
//! The kit then judges it as any other, so a header that contradicts the body
//! is still refused.

use axum::{
    body::{Body, Bytes, to_bytes},
    extract::Request,
    http::{HeaderMap, HeaderName, HeaderValue, Method, request::Parts},
    middleware::Next,
    response::Response,
};
use serde_json::{Value, json};

use crate::{log::Log, server::RequestInfo};

const METHOD: HeaderName = HeaderName::from_static("mcp-method");
const NAME: HeaderName = HeaderName::from_static("mcp-name");
const METHODS: [&str; 3] = ["events/list", "events/subscribe", "events/unsubscribe"];

/// The method header of a request without a name, set aside so that the kit
/// does not refuse the request before its body is read.
#[derive(Clone)]
struct SetAside(HeaderValue);

/// A request whose headers now name it, on its way back to the front door.
#[derive(Clone)]
struct Named {
    parts: Parts,
    body: Bytes,
}

/// Whether the method header set aside from this request contradicts its body.
pub fn contradicts(parts: &Parts, message: &Value) -> bool {
    let sent = parts.extensions.get::<SetAside>();
    sent.is_some_and(|SetAside(sent)| {
        message["method"]
            .as_str()
            .is_none_or(|method| sent != method)
    })
}

/// Fills in the headers of a signed-in event request that arrived without a
/// method header. `None` if this is not such a request.
pub fn name(parts: &Parts, body: &Bytes, message: &Value) -> Option<Response> {
    let method = message["method"]
        .as_str()
        .filter(|method| METHODS.contains(method))?;
    if parts.headers.contains_key(METHOD) {
        return None;
    }

    let mut parts = parts.clone();
    parts
        .headers
        .insert(METHOD, HeaderValue::from_str(method).ok()?);
    if let Some(name) = message["params"]["name"]
        .as_str()
        .filter(|_| !parts.headers.contains_key(NAME))
        .and_then(|name| HeaderValue::from_str(name).ok())
    {
        parts.headers.insert(NAME, name);
    }

    let mut response = Response::default();
    response.extensions_mut().insert(Named {
        parts,
        body: body.clone(),
    });
    Some(response)
}

/// Runs a request, and an event request without full headers a second time.
/// Logs which of the headers each event request had, and its outcome.
pub async fn run(mut request: Request, next: Next, log: Log) -> Response {
    if request.method() != Method::POST || request.uri().path() != "/mcp" {
        return next.run(request).await;
    }
    let id = request.extensions().get::<RequestInfo>().cloned();
    let method_header = request.headers().contains_key(METHOD);
    let name_header = request.headers().contains_key(NAME);
    let mut method = event_method(request.headers());
    if method.is_some_and(|method| method != "events/list")
        && !name_header
        && let Some(sent) = request.headers_mut().remove(METHOD)
    {
        request.extensions_mut().insert(SetAside(sent));
    }

    let mut response = next.clone().run(request).await;
    if let Some(Named { parts, body }) = response.extensions_mut().remove() {
        method = event_method(&parts.headers);
        response = next.run(Request::from_parts(parts, Body::from(body))).await;
    }
    let Some(method) = method else {
        return response;
    };

    // Answers to event requests are short and never streamed.
    let (parts, body) = response.into_parts();
    let body = to_bytes(body, usize::MAX).await.unwrap_or_default();
    let answer: Value = serde_json::from_slice(&body).unwrap_or_default();
    log.info(
        "mcp_events_request",
        json!({
            "requestId": id.map(|info| info.id),
            "method": method,
            "methodHeader": method_header,
            "nameHeader": name_header,
            "status": parts.status.as_u16(),
            "errorCode": answer["error"]["code"],
        }),
    );
    Response::from_parts(parts, Body::from(body))
}

/// The event method that the headers name.
fn event_method(headers: &HeaderMap) -> Option<&'static str> {
    let sent = headers.get(METHOD)?;
    METHODS.into_iter().find(|method| sent == method)
}
