//! Which hosts count as inside the tailnet, where plain HTTP is allowed.

use std::net::{Ipv4Addr, Ipv6Addr};

/// Whether `host` is a `*.ts.net` name, a CGNAT address (`100.64.0.0/10`) or
/// an address in the Tailscale ULA prefix (`fd7a:115c:a1e0::/48`).
#[must_use]
pub fn is_tailnet_host(host: &str) -> bool {
    let host = host.trim();
    let host = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host)
        .to_ascii_lowercase();

    if let Ok(address) = host.parse::<Ipv4Addr>() {
        let [first, second, ..] = address.octets();
        return first == 100 && (64..=127).contains(&second);
    }
    if let Ok(address) = host.parse::<Ipv6Addr>() {
        return address.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0];
    }

    host.ends_with(".ts.net")
}

#[cfg(test)]
mod tests {
    use super::is_tailnet_host;

    #[test]
    fn recognises_only_tailnet_hosts() {
        for host in [
            "100.64.0.1",
            "100.127.255.255",
            "box.tail1.ts.net",
            "[fd7a:115c:a1e0::1]",
            "BOX.TS.NET",
        ] {
            assert!(is_tailnet_host(host), "{host}");
        }
        for host in [
            "",
            "100.63.0.1",
            "100.128.0.1",
            "127.0.0.1",
            "ts.net.example.com",
            "fd7a:115c:a1e1::1",
        ] {
            assert!(!is_tailnet_host(host), "{host}");
        }
    }
}
