//! Callback URL policy: which webhook targets DevSpace may contact.

use std::{
    net::{IpAddr, Ipv6Addr, SocketAddr},
    sync::Arc,
};

use mcp_kit::BoxFuture;
use url::{Host, Url};

const MAX_URL_LENGTH: usize = 2048;

/// Why a callback URL was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    InvalidUrl,
    Credentials,
    Fragment,
    NotHttps,
    OwnHost,
    HostNotAllowed,
    NonGlobalAddress,
    NonGlobalAnswer,
    Unresolvable,
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidUrl => "Webhook URL is not a valid absolute URL",
            Self::Credentials => "Webhook URL must not contain credentials",
            Self::Fragment => "Webhook URL must not contain a fragment",
            Self::NotHttps => "Webhook URL must use https",
            Self::OwnHost => "Webhook URL must not point at this DevSpace server",
            Self::HostNotAllowed => "Webhook URL host is not in t3.events.allowedWebhookHosts",
            Self::NonGlobalAddress => "Webhook URL must point at a public address",
            Self::NonGlobalAnswer => "Webhook URL host resolves to a non-public address",
            Self::Unresolvable => "Webhook URL host does not resolve",
        })
    }
}

impl std::error::Error for Refusal {}

/// Resolves a hostname to every address it has.
pub type Resolver =
    Arc<dyn Fn(String) -> BoxFuture<'static, std::io::Result<Vec<IpAddr>>> + Send + Sync>;

#[derive(Clone)]
pub struct TargetPolicy {
    own_host: String,
    allowed_hosts: Option<Vec<String>>,
    /// Tests only: also accept loopback callbacks over `http:`. No setting maps to this.
    allow_loopback: bool,
    resolver: Resolver,
}

impl TargetPolicy {
    /// `public_base_url` is DevSpace's own origin. Callbacks to its host are refused.
    ///
    /// # Errors
    ///
    /// Returns an error if `public_base_url` has no host.
    pub fn new(public_base_url: &str, allowed_hosts: Option<Vec<String>>) -> Result<Self, Refusal> {
        let own = Url::parse(public_base_url).map_err(|_| Refusal::InvalidUrl)?;

        Ok(Self {
            own_host: normalize(own.host_str().ok_or(Refusal::InvalidUrl)?),
            allowed_hosts,
            allow_loopback: false,
            resolver: Arc::new(|host| {
                Box::pin(async move {
                    let found = tokio::net::lookup_host((host.as_str(), 0)).await?;

                    Ok(found.map(|address| address.ip()).collect())
                })
            }),
        })
    }

    #[must_use]
    pub(crate) fn allow_loopback(mut self, allow: bool) -> Self {
        self.allow_loopback = allow;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_resolver(mut self, resolver: Resolver) -> Self {
        self.resolver = resolver;
        self
    }

    /// Checks a callback URL's syntax and host without network access.
    ///
    /// # Errors
    ///
    /// Returns why the URL is refused.
    pub fn validate(&self, raw: &str) -> Result<Url, Refusal> {
        if raw.encode_utf16().count() > MAX_URL_LENGTH {
            return Err(Refusal::InvalidUrl);
        }
        let url = Url::parse(raw).map_err(|_| Refusal::InvalidUrl)?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err(Refusal::Credentials);
        }
        if raw.contains('#') {
            return Err(Refusal::Fragment);
        }

        let host = normalize(url.host_str().unwrap_or_default());
        let address = literal(&url);
        let loopback = host == "localhost" || address.is_some_and(is_loopback);
        if self.allow_loopback && loopback && matches!(url.scheme(), "http" | "https") {
            return Ok(url);
        }
        if url.scheme() != "https" {
            return Err(Refusal::NotHttps);
        }
        if host == self.own_host {
            return Err(Refusal::OwnHost);
        }
        if self
            .allowed_hosts
            .as_ref()
            .is_some_and(|allowed| !allowed.contains(&host))
        {
            return Err(Refusal::HostNotAllowed);
        }
        if host == "localhost"
            || host.ends_with(".localhost")
            || address.is_some_and(|address| !is_global(address))
        {
            return Err(Refusal::NonGlobalAddress);
        }

        Ok(url)
    }

    /// Validates the URL and resolves its host. Connect only to the returned addresses, so a second
    /// DNS answer cannot redirect the socket.
    pub(crate) async fn resolve(&self, url: &Url) -> Result<Vec<SocketAddr>, Refusal> {
        self.validate(url.as_str())?;
        if let Some(address) = literal(url) {
            return Ok(vec![SocketAddr::new(address, 0)]);
        }

        let host = normalize(url.host_str().unwrap_or_default());
        let addresses = (self.resolver)(host)
            .await
            .map_err(|_| Refusal::Unresolvable)?;
        if addresses.is_empty() {
            return Err(Refusal::Unresolvable);
        }
        if !addresses
            .iter()
            .all(|address| is_global(*address) || (self.allow_loopback && is_loopback(*address)))
        {
            return Err(Refusal::NonGlobalAnswer);
        }

        // Port 0 takes the URL's port.
        Ok(addresses
            .into_iter()
            .map(|address| SocketAddr::new(address, 0))
            .collect())
    }
}

fn literal(url: &Url) -> Option<IpAddr> {
    match url.host()? {
        Host::Ipv4(address) => Some(address.into()),
        Host::Ipv6(address) => Some(address.into()),
        Host::Domain(_) => None,
    }
}

/// Lowercase, without a trailing root dot.
fn normalize(host: &str) -> String {
    host.strip_suffix('.').unwrap_or(host).to_lowercase()
}

fn is_loopback(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => address.is_loopback(),
        IpAddr::V6(address) => {
            address.is_loopback()
                || address
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| mapped.is_loopback())
        }
    }
}

/// IPv4 ranges that are not globally reachable (IANA special-purpose registry), plus multicast.
const NON_GLOBAL_IPV4: [([u8; 4], u32); 15] = [
    ([0, 0, 0, 0], 8),
    ([10, 0, 0, 0], 8),
    ([100, 64, 0, 0], 10),
    ([127, 0, 0, 0], 8),
    ([169, 254, 0, 0], 16),
    ([172, 16, 0, 0], 12),
    ([192, 0, 0, 0], 24),
    ([192, 0, 2, 0], 24),
    ([192, 88, 99, 0], 24),
    ([192, 168, 0, 0], 16),
    ([198, 18, 0, 0], 15),
    ([198, 51, 100, 0], 24),
    ([203, 0, 113, 0], 24),
    ([224, 0, 0, 0], 4),
    ([240, 0, 0, 0], 4),
];

/// Whether an address is globally reachable. IPv6 is default-deny: only global unicast passes, minus
/// its non-global blocks, and a form that embeds an IPv4 address is judged by that address.
pub fn is_global(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => is_global_v4(address.to_bits()),
        IpAddr::V6(address) => {
            let bits = address.to_bits();
            let within =
                |base: Ipv6Addr, prefix: u32| (bits ^ base.to_bits()) >> (128 - prefix) == 0;
            let block =
                |a, b, c, d, e, f, prefix| within(Ipv6Addr::new(a, b, c, d, e, f, 0, 0), prefix);

            if block(0, 0, 0, 0, 0, 0xffff, 96) || block(0x64, 0xff9b, 0, 0, 0, 0, 96) {
                return is_global_v4(bits as u32);
            }
            if block(0x2002, 0, 0, 0, 0, 0, 16) {
                return is_global_v4((bits >> 80) as u32);
            }

            block(0x2000, 0, 0, 0, 0, 0, 3)
                && !block(0x2001, 0, 0, 0, 0, 0, 23)
                && !block(0x2001, 0xdb8, 0, 0, 0, 0, 32)
                && !block(0x3fff, 0, 0, 0, 0, 0, 20)
        }
    }
}

fn is_global_v4(bits: u32) -> bool {
    !NON_GLOBAL_IPV4
        .iter()
        .any(|(base, prefix)| (bits ^ u32::from_be_bytes(*base)) >> (32 - prefix) == 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> TargetPolicy {
        TargetPolicy::new("https://devspace.example.com", None).unwrap()
    }

    fn answering(answer: Result<Vec<&'static str>, ()>) -> TargetPolicy {
        policy().with_resolver(Arc::new(move |_| {
            let answer = answer
                .clone()
                .map(|found| found.iter().map(|ip| ip.parse().unwrap()).collect())
                .map_err(|()| std::io::Error::other("ENOTFOUND"));
            Box::pin(async move { answer })
        }))
    }

    #[test]
    fn refuses_bad_syntax_and_own_host() {
        let long = format!("https://hooks.example.net/{}", "a".repeat(2048));
        for (raw, refusal) in [
            ("not a url", Refusal::InvalidUrl),
            (&long, Refusal::InvalidUrl),
            ("http://hooks.example.net/hook", Refusal::NotHttps),
            ("ftp://hooks.example.net/hook", Refusal::NotHttps),
            ("mailto:hooks@example.net", Refusal::NotHttps),
            (
                "https://user:pass@hooks.example.net/hook",
                Refusal::Credentials,
            ),
            ("https://user@hooks.example.net/hook", Refusal::Credentials),
            ("https://hooks.example.net/hook#frag", Refusal::Fragment),
            ("https://hooks.example.net/hook#", Refusal::Fragment),
            ("https://devspace.example.com/hook", Refusal::OwnHost),
            ("https://DevSpace.Example.COM./other", Refusal::OwnHost),
        ] {
            assert_eq!(policy().validate(raw), Err(refusal), "{raw}");
        }
    }

    /// Stored URLs identify subscriptions, so they must serialize as the TypeScript server wrote them.
    #[test]
    fn serializes_urls_like_the_typescript_server() {
        for (raw, href) in [
            (
                "https://hooks.example.net/t3?x=1",
                "https://hooks.example.net/t3?x=1",
            ),
            ("https://Hooks.Example.net", "https://hooks.example.net/"),
            (
                "https://h.example/a b?x='1'&y=^|`{}\"<>",
                "https://h.example/a%20b?x=%271%27&y=^|`{}%22%3C%3E",
            ),
            (
                "https://h.example/a/../b/%7e?q=é",
                "https://h.example/b/%7e?q=%C3%A9",
            ),
            (
                "https://h.example:443/x^|`{}\"<>'",
                "https://h.example/x%5E|%60%7B%7D%22%3C%3E'",
            ),
            ("https://bücher.example/", "https://xn--bcher-kva.example/"),
            ("https://h.example/a\\b", "https://h.example/a/b"),
        ] {
            assert_eq!(policy().validate(raw).unwrap().as_str(), href);
        }
    }

    #[test]
    fn refuses_every_spelling_of_a_private_host() {
        for host in [
            "127.0.0.1",
            "2130706433",
            "0x7f.1",
            "127.1",
            "017700000001",
            "0.0.0.0",
            "10.1.2.3",
            "100.64.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.0.8",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "[::]",
            "[::1]",
            "[fe80::1]",
            "[fc00::1]",
            "[fd12:3456::1]",
            "[fec0::1]",
            "[ff02::1]",
            "[100::1]",
            "[::ffff:127.0.0.1]",
            "[::ffff:7f00:1]",
            "[::ffff:10.0.0.1]",
            "[::ffff:169.254.169.254]",
            "[::127.0.0.1]",
            "[64:ff9b::a00:1]",
            "[64:ff9b:1::1]",
            "[2002:7f00:1::1]",
            "[2002:c0a8:101::1]",
            "[2001::1]",
            "[2001:db8::1]",
            "[3fff::1]",
            "localhost",
            "LocalHost.",
            "metadata.localhost",
        ] {
            let refused = policy().validate(&format!("https://{host}/hook"));
            assert_eq!(refused, Err(Refusal::NonGlobalAddress), "{host}");
        }

        for address in [
            "8.8.8.8",
            "1.1.1.1",
            "172.32.0.1",
            "2606:4700:4700::1111",
            "::ffff:8.8.8.8",
            "64:ff9b::808:808",
            "2002:808:808::1",
        ] {
            assert!(is_global(address.parse().unwrap()), "{address}");
        }
        assert!(policy().validate("https://8.8.8.8:8443/hook").is_ok());
        assert!(policy().validate("https://[2606:4700:4700::1111]/").is_ok());
    }

    #[test]
    fn the_allowlist_narrows_but_never_admits_a_private_address() {
        let allowing = |host: &str| {
            TargetPolicy::new("https://devspace.example.com", Some(vec![host.into()])).unwrap()
        };
        let hooks = allowing("hooks.example.net");

        assert!(hooks.validate("https://HOOKS.example.net./hook").is_ok());
        for host in ["other.example.net", "sub.hooks.example.net"] {
            let refused = hooks.validate(&format!("https://{host}/hook"));
            assert_eq!(refused, Err(Refusal::HostNotAllowed));
        }
        assert_eq!(
            allowing("10.0.0.1").validate("https://10.0.0.1/hook"),
            Err(Refusal::NonGlobalAddress)
        );
    }

    #[test]
    fn the_loopback_seam_admits_only_loopback() {
        let seam = policy().allow_loopback(true);

        for url in [
            "http://127.0.0.1:4555/hook",
            "http://localhost:4555/hook",
            "http://[::1]:4555/hook",
        ] {
            assert!(seam.validate(url).is_ok(), "{url}");
            assert_eq!(policy().validate(url), Err(Refusal::NotHttps), "{url}");
        }
        for url in ["http://hooks.example.net/hook", "http://10.0.0.1/hook"] {
            assert_eq!(seam.validate(url), Err(Refusal::NotHttps), "{url}");
        }
    }

    #[tokio::test]
    async fn one_private_answer_refuses_the_host() {
        let url = Url::parse("https://hooks.example.net/").unwrap();
        let public = answering(Ok(vec!["93.184.216.34", "2606:2800:220:1::1"]));

        assert_eq!(public.resolve(&url).await.unwrap().len(), 2);
        for (answer, refusal) in [
            (
                Ok(vec!["93.184.216.34", "10.0.0.5"]),
                Refusal::NonGlobalAnswer,
            ),
            (Ok(vec!["::ffff:127.0.0.1"]), Refusal::NonGlobalAnswer),
            (Ok(vec!["127.0.0.1"]), Refusal::NonGlobalAnswer),
            (Ok(vec![]), Refusal::Unresolvable),
            (Err(()), Refusal::Unresolvable),
        ] {
            assert_eq!(answering(answer).resolve(&url).await, Err(refusal));
        }

        let seam = answering(Ok(vec!["127.0.0.1"])).allow_loopback(true);
        assert!(seam.resolve(&url).await.is_ok());
    }
}
