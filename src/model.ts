import { isIP } from "node:net";

/** The service type Agama announces, as a DNS name suffix of every service instance. */
export const SERVICE_TYPE = "_https._tcp.local";
/** The subtype query that lists only Agama instances (RFC 6763 §7.1). */
export const QUERY_NAME = `_agama._sub.${SERVICE_TYPE}`;
/** Agama always serves its API on 443. */
export const HTTPS_PORT = 443;
/** Port announced by older Agama images because of a bug (Agama change A4). */
export const BUGGY_PORT = 433;

export type AddressFamily = "IPv4" | "IPv6";
export type AddressScope = "loopback" | "link-local" | "private" | "ula" | "global";
export type InstanceState = "active" | "stale";

export interface InstanceAddress {
  address: string;
  family: AddressFamily;
  scope: AddressScope;
}

/** An instance as served by the API (§5.1). */
export interface Instance {
  id: string;
  name: string;
  host: string;
  hostname: string;
  port: number;
  url: string;
  addresses: InstanceAddress[];
  txt: Record<string, string>;
  state: InstanceState;
  firstSeen: string;
  lastSeen: string;
}

/**
 * What a discovery source heard about one service instance. Partial
 * observations (without host or addresses) only refresh known instances.
 */
export interface Observation {
  /** Service instance name as announced, without the service type. */
  name: string;
  host?: string;
  port?: number;
  addresses: string[];
  txt?: Record<string, string>;
  /** The addresses are the complete current list (fake source): replace instead of merging. */
  complete?: boolean;
}

/** The registry key: the full service instance name, lower-cased. */
export function instanceId(name: string): string {
  return `${name}.${SERVICE_TYPE}`.toLowerCase();
}

/** Strips a trailing dot from a DNS name. */
export function normalizeHost(host: string): string {
  return host.endsWith(".") ? host.slice(0, -1) : host;
}

/** `host` without `.local`. */
export function hostnameOf(host: string): string {
  const h = normalizeHost(host);
  return h.toLowerCase().endsWith(".local") ? h.slice(0, -".local".length) : h;
}

/** The URL to open (§5.2): the port is left out when it is 443 or the buggy 433. */
export function urlFor(host: string, port: number): string {
  const h = normalizeHost(host);
  return port === HTTPS_PORT || port === BUGGY_PORT ? `https://${h}` : `https://${h}:${port}`;
}

/** The HTTPS URL of an instance by one of its addresses, e.g. `https://[fd00::1]:9443`. */
export function addressUrl(address: string, port: number): string {
  return urlFor(isIP(address) === 6 ? `[${address}]` : address, port);
}

/** Canonical text form of an IP address (lower case, compressed IPv6), or undefined if invalid. */
export function normalizeAddress(address: string): string | undefined {
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6 || address.includes("%")) return undefined;
  try {
    return new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
}

export function addressFamily(address: string): AddressFamily {
  return isIP(address) === 4 ? "IPv4" : "IPv6";
}

function ipv4Scope(address: string): AddressScope {
  const [a, b] = address.split(".").map(Number) as [number, number];
  if (a === 127) return "loopback";
  if (a === 169 && b === 254) return "link-local";
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "private";
  return "global";
}

/** Scope of an address as defined in §5.1. Expects a normalized address. */
export function addressScope(address: string): AddressScope {
  if (isIP(address) === 4) return ipv4Scope(address);
  const lower = address.toLowerCase();
  // IPv4-mapped (::ffff:192.168.1.1, normalized to ::ffff:c0a8:101)
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return ipv4Scope(mapped[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (mappedHex) {
    const [hi, lo] = [parseInt(mappedHex[1]!, 16), parseInt(mappedHex[2]!, 16)];
    return ipv4Scope(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (lower === "::1") return "loopback";
  const first = parseInt(lower.split(":")[0] || "0", 16);
  if ((first & 0xffc0) === 0xfe80) return "link-local";
  if ((first & 0xfe00) === 0xfc00) return "ula";
  return "global";
}

/** Builds the API representation of a list of addresses: IPv4 first, then IPv6, each in the given order. */
export function describeAddresses(addresses: Iterable<string>): InstanceAddress[] {
  const list = [...addresses].map((address) => ({
    address,
    family: addressFamily(address),
    scope: addressScope(address),
  }));
  return [...list.filter((a) => a.family === "IPv4"), ...list.filter((a) => a.family === "IPv6")];
}
