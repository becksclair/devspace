import { lookup as dnsLookup } from "node:dns/promises";
import { isIPv4, isIPv6, type LookupFunction } from "node:net";

/** Why a webhook callback URL was refused. */
export type WebhookUrlRejection =
  | "invalid_url"
  | "credentials"
  | "fragment"
  | "not_https"
  | "own_host"
  | "host_not_allowed"
  | "non_global_address"
  | "unresolvable";

export class WebhookUrlError extends Error {
  constructor(
    readonly reason: WebhookUrlRejection,
    message: string,
  ) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

export interface WebhookUrlPolicy {
  /** DevSpace's own public base URL; callbacks to its hostname are refused. */
  publicBaseUrl: string;
  /** When set, the only callback hostnames accepted (lowercase, exact match). */
  allowedHosts?: readonly string[];
  /**
   * Tests only: also accept `http:` and `https:` callbacks whose host is loopback, and loopback DNS
   * answers. No configuration setting maps to this.
   */
  allowLoopbackForTests?: boolean;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Resolves a hostname to every address it has. */
export type ResolveAll = (hostname: string) => Promise<ResolvedAddress[]>;

const MAX_URL_LENGTH = 2048;

/** IPv4 ranges that are not globally reachable (IANA IPv4 Special-Purpose Address Registry), plus multicast. */
const NON_GLOBAL_IPV4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
].map(ipv4Cidr);

/** IPv6 is default-deny: only global unicast passes, minus these non-global blocks inside it. */
const IPV6_GLOBAL_UNICAST = ipv6Cidr("2000::/3");
const NON_GLOBAL_IPV6_IN_GLOBAL_UNICAST = ["2001::/23", "2001:db8::/32", "3fff::/20"].map(ipv6Cidr);

/** IPv6 blocks that carry an IPv4 address; the embedded address decides. */
const EMBEDDED_IPV4 = [
  { cidr: ipv6Cidr("::ffff:0:0/96"), shift: 0n },
  { cidr: ipv6Cidr("64:ff9b::/96"), shift: 0n },
  { cidr: ipv6Cidr("2002::/16"), shift: 80n },
];

interface Cidr<T> {
  base: T;
  mask: T;
}

/**
 * Checks a callback URL's syntax and its host without any network access. A hostname that is not an
 * IP literal still needs `resolveWebhookTarget` before connecting.
 */
export function validateWebhookUrl(raw: string, policy: WebhookUrlPolicy): URL {
  const url = raw.length <= MAX_URL_LENGTH ? URL.parse(raw) : null;
  if (!url) throw new WebhookUrlError("invalid_url", "Webhook URL is not a valid absolute URL");
  if (url.username || url.password) {
    throw new WebhookUrlError("credentials", "Webhook URL must not contain credentials");
  }
  if (raw.includes("#")) throw new WebhookUrlError("fragment", "Webhook URL must not contain a fragment");

  const host = normalizeHost(url.hostname);
  if (policy.allowLoopbackForTests && (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(host)) {
    return url;
  }
  if (url.protocol !== "https:") throw new WebhookUrlError("not_https", "Webhook URL must use https");
  if (host === normalizeHost(new URL(policy.publicBaseUrl).hostname)) {
    throw new WebhookUrlError("own_host", "Webhook URL must not point at this DevSpace server");
  }
  if (policy.allowedHosts && !policy.allowedHosts.includes(host)) {
    throw new WebhookUrlError("host_not_allowed", "Webhook URL host is not in t3.events.allowedWebhookHosts");
  }
  if (host === "localhost" || host.endsWith(".localhost") || (isIpLiteral(host) && !isGlobalAddress(host))) {
    throw new WebhookUrlError("non_global_address", "Webhook URL must point at a public address");
  }

  return url;
}

/**
 * Validates the URL and resolves its host, refusing it when any address is not global. Connect only
 * to the returned addresses (see `pinnedLookup`), so a second DNS answer cannot redirect the socket.
 */
export async function resolveWebhookTarget(
  url: URL,
  policy: WebhookUrlPolicy,
  resolveAll: ResolveAll = resolveWithDns,
): Promise<ResolvedAddress[]> {
  validateWebhookUrl(url.href, policy);

  const host = normalizeHost(url.hostname);
  if (isIpLiteral(host)) return [{ address: host, family: isIPv4(host) ? 4 : 6 }];

  let addresses: ResolvedAddress[];
  try {
    addresses = await resolveAll(host);
  } catch {
    throw new WebhookUrlError("unresolvable", "Webhook URL host does not resolve");
  }
  if (addresses.length === 0) throw new WebhookUrlError("unresolvable", "Webhook URL host does not resolve");

  const accepted = (address: string) =>
    isGlobalAddress(address) || (policy.allowLoopbackForTests === true && isLoopbackAddress(address));
  if (!addresses.every((entry) => accepted(entry.address))) {
    throw new WebhookUrlError("non_global_address", "Webhook URL host resolves to a non-public address");
  }

  return addresses;
}

/** A socket `lookup` that answers only with already validated addresses. */
export function pinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  const pinned = [...addresses];

  return (_hostname, options, callback) => {
    if (options.all) {
      callback(null, pinned);

      return;
    }

    const match = pinned.find((entry) => !options.family || entry.family === options.family);
    if (!match) {
      callback(Object.assign(new Error("No pinned address for the requested family"), { code: "ENOTFOUND" }), "", 0);

      return;
    }

    callback(null, match.address, match.family);
  };
}

/** Whether an IPv4 or IPv6 address is globally reachable. Anything that is not an IP address is not. */
export function isGlobalAddress(address: string): boolean {
  if (isIPv4(address)) return isGlobalIpv4(ipv4ToNumber(address));
  // A zone index (`fe80::1%en0`) only qualifies link-local addresses.
  if (!isIPv6(address) || address.includes("%")) return false;

  const value = ipv6ToBigInt(address);
  const embedded = EMBEDDED_IPV4.find((entry) => inIpv6Cidr(value, entry.cidr));
  if (embedded) return isGlobalIpv4(Number((value >> embedded.shift) & 0xffffffffn));

  return (
    inIpv6Cidr(value, IPV6_GLOBAL_UNICAST) && !NON_GLOBAL_IPV6_IN_GLOBAL_UNICAST.some((cidr) => inIpv6Cidr(value, cidr))
  );
}

async function resolveWithDns(hostname: string): Promise<ResolvedAddress[]> {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });

  return results.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
}

function isGlobalIpv4(value: number): boolean {
  return !NON_GLOBAL_IPV4.some((cidr) => inIpv4Cidr(value, cidr));
}

function isLoopbackAddress(address: string): boolean {
  if (isIPv4(address)) return ipv4ToNumber(address) >>> 24 === 127;
  if (!isIPv6(address)) return false;

  const value = ipv6ToBigInt(address);
  if (value === 1n) return true;

  return inIpv6Cidr(value, EMBEDDED_IPV4[0].cidr) && Number(value & 0xffffffffn) >>> 24 === 127;
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || isLoopbackAddress(host);
}

function isIpLiteral(host: string): boolean {
  return isIPv4(host) || isIPv6(host);
}

/** Lowercase, without IPv6 brackets or a trailing root dot. */
function normalizeHost(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");

  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function inIpv4Cidr(value: number, cidr: Cidr<number>): boolean {
  return (value & cidr.mask) >>> 0 === cidr.base;
}

function inIpv6Cidr(value: bigint, cidr: Cidr<bigint>): boolean {
  return (value & cidr.mask) === cidr.base;
}

function ipv4Cidr(notation: string): Cidr<number> {
  const [address, prefix] = notation.split("/");
  const bits = Number(prefix);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;

  return { base: (ipv4ToNumber(address) & mask) >>> 0, mask };
}

function ipv6Cidr(notation: string): Cidr<bigint> {
  const [address, prefix] = notation.split("/");
  const bits = BigInt(prefix);
  const all = (1n << 128n) - 1n;
  const mask = (all << (128n - bits)) & all;

  return { base: ipv6ToBigInt(address) & mask, mask };
}

function ipv4ToNumber(address: string): number {
  return address.split(".").reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
}

/** Expects an address that `isIPv6` accepts, with or without a trailing dotted IPv4 part. */
function ipv6ToBigInt(address: string): bigint {
  let text = address;
  const dotted = text.lastIndexOf(".") === -1 ? undefined : text.slice(text.lastIndexOf(":") + 1);
  if (dotted) {
    const value = ipv4ToNumber(dotted);
    text = `${text.slice(0, -dotted.length)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }

  const [head, tail] = text.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array<string>(8 - headGroups.length - tailGroups.length).fill("0");

  return [...headGroups, ...fill, ...tailGroups].reduce((value, group) => (value << 16n) | BigInt(`0x${group}`), 0n);
}
