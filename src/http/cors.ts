import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

/** Names that reach the loopback server (§8.2). */
export const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** Whether a listening address is a loopback address (or the default loopback pair). */
export function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined) return true;
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  return isIP(h) === 4 && h.startsWith("127.");
}

/** Parses and normalizes an origin (`scheme://host[:port]`). Returns undefined if invalid. */
export function normalizeOrigin(value: string): string | undefined {
  if (value === "*") return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.origin === "null" || url.username || url.password || url.search || url.hash) return undefined;
  if (url.pathname !== "/" || /\/\/.*\/./.test(value)) return undefined;
  // The form browsers send: lower case, without a default port or a trailing slash.
  return url.origin;
}

export interface AccessPolicyOptions {
  /** Allowed origins; `*` allows any. */
  allowOrigins: string[];
  /** Extra allowed `Host` names (§8.2). */
  allowHosts?: string[];
  /** Listening address; undefined is the default loopback pair. */
  listenHost?: string;
}

export const PREFLIGHT_MAX_AGE = 600;

/** The origin allow-list (§8.3) and the `Host` check (§8.2). */
export class AccessPolicy {
  readonly anyOrigin: boolean;
  readonly origins: ReadonlySet<string>;
  readonly hostCheck: boolean;
  private readonly hostNames: Set<string>;
  private port = 0;

  constructor(options: AccessPolicyOptions) {
    const origins = options.allowOrigins.map((o) => normalizeOrigin(o) ?? o);
    this.anyOrigin = origins.includes("*");
    this.origins = new Set(origins.filter((o) => o !== "*"));
    const extra = (options.allowHosts ?? []).map((h) => h.toLowerCase().replace(/\.$/, ""));
    this.hostCheck = isLoopbackHost(options.listenHost) || extra.length > 0;
    this.hostNames = new Set([...LOOPBACK_HOSTS, ...extra]);
  }

  /** Sets the listening port, known after binding. */
  setPort(port: number): void {
    this.port = port;
  }

  /** The `Host` check against DNS rebinding (§8.2). */
  isHostAllowed(hostHeader: string | undefined): boolean {
    if (!this.hostCheck) return true;
    if (!hostHeader) return false;
    const match = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(hostHeader.trim().toLowerCase());
    if (!match) return false;
    const name = match[1]!.replace(/\.$/, "");
    const port = match[2] === undefined ? 80 : Number(match[2]);
    return this.hostNames.has(name) && port === this.port;
  }

  isOriginAllowed(origin: string): boolean {
    return this.anyOrigin || this.origins.has(origin);
  }

  /**
   * Whether `origin` is this server itself, as seen in the `Host` header: the status page's
   * WebSocket. Use only after the `Host` check.
   */
  isSameOrigin(origin: string, hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    return normalizeOrigin(`http://${hostHeader}`) === normalizeOrigin(origin);
  }

  /** CORS headers for any response to `req` (§5.7, §8.3). Empty for other origins. */
  corsHeaders(req: IncomingMessage): Record<string, string> {
    const origin = req.headers.origin;
    if (origin === undefined || !this.isOriginAllowed(origin)) return {};
    return this.anyOrigin
      ? { "Access-Control-Allow-Origin": "*" }
      : { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  }

  /** Headers for a CORS preflight from an allowed origin, including Private Network Access. */
  preflightHeaders(req: IncomingMessage): Record<string, string> {
    const base = this.corsHeaders(req);
    if (!("Access-Control-Allow-Origin" in base)) return {};
    const headers: Record<string, string> = {
      ...base,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type",
      "Access-Control-Max-Age": String(PREFLIGHT_MAX_AGE),
    };
    if (req.headers["access-control-request-private-network"] === "true") {
      headers["Access-Control-Allow-Private-Network"] = "true";
    }
    return headers;
  }

  /** Human description of the allowed origins. */
  describeOrigins(): string {
    return this.anyOrigin ? "*" : [...this.origins].join(", ");
  }
}
