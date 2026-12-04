import { isIPv4 } from "node:net";
import { parseArgs as nodeParseArgs } from "node:util";
import { normalizeOrigin } from "./http/cors.js";
import { LOG_LEVELS, type LogLevel } from "./log.js";
import { DEFAULT_SCAN_MS, MAX_SCAN_MS, MIN_SCAN_MS } from "./scanner.js";
import { DEFAULT_PORT } from "./server.js";

export class UsageError extends Error {}

/** Default allowed origins: any during the development phase (§8.3, decision 2). */
export const DEFAULT_ORIGINS = ["*"];
export const MIN_REFRESH_MS = 10_000;

interface CommonConfig {
  interface?: string;
  fake?: string;
  logLevel: LogLevel;
  jsonLogs: boolean;
}

export interface ServeConfig extends CommonConfig {
  command: "serve";
  port: number;
  host?: string;
  allowOrigins: string[];
  allowHosts: string[];
  refreshMs: number;
  staleAfterMs: number;
  expireAfterMs: number;
}

export interface ScanConfig extends CommonConfig {
  command: "scan";
  durationMs: number;
  json: boolean;
}

export type Command = ServeConfig | ScanConfig | { command: "help" } | { command: "version" };

export const USAGE = `Usage:
  agama-discovery-server [serve] [options]   run the discovery server
  agama-discovery-server scan [options]      scan once, print the result and exit

Server options:
  --port <n>                HTTP port (default ${DEFAULT_PORT}) [AGAMA_DISCOVERY_PORT]
  --host <addr>             listening address (default 127.0.0.1 and ::1) [AGAMA_DISCOVERY_HOST]
  --allow-origin <origin>   allowed web page origin, repeatable, "*" for any
                            (default ${DEFAULT_ORIGINS.join(", ")}) [AGAMA_DISCOVERY_ORIGINS, comma-separated]
  --allow-host <name>       extra allowed Host header name, repeatable
  --refresh <duration>      query interval (default 60s, at least 10s)
  --stale-after <duration>  mark instances stale after this silence (default 150s)
  --expire-after <duration> remove instances after this silence (default 10m)

Scan options:
  --duration <duration>     how long to listen for answers (default 3s, 1s to 30s)
  --json                    print JSON instead of a table

Common options:
  --interface <addr>        network interface (by its IPv4 address) for mDNS
                            (default all) [AGAMA_DISCOVERY_INTERFACE]
  --fake <file>             read instances from a JSON file instead of mDNS
  --log-level <level>       error, warn, info or debug (default info) [AGAMA_DISCOVERY_LOG_LEVEL]
  --json-logs               print every output line as a JSON object
  --version                 print the version
  --help                    print this help

Durations: 500ms, 30s, 10m, 1h, or a number of seconds.
Exit codes: 0 ok, 1 cannot listen, 2 usage error, 3 scan found nothing.`;

/** Parses `500ms`, `30s`, `10m`, `1h` or a number of seconds into milliseconds. */
export function parseDuration(text: string): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i.exec(text);
  if (!match) throw new UsageError(`Invalid duration "${text}" (use for example 500ms, 30s or 10m)`);
  const value = Number(match[1]);
  const unit = (match[2] ?? "s").toLowerCase();
  const factor = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit]!;
  return Math.round(value * factor);
}

function parsePort(text: string, from: string): number {
  if (!/^\d+$/.test(text) || Number(text) > 65535) {
    throw new UsageError(`Invalid port "${text}" in ${from} (use 0 to 65535)`);
  }
  return Number(text);
}

function parseOrigins(values: string[], from: string): string[] {
  const origins = values.map((v) => v.trim()).filter((v) => v !== "");
  if (origins.length === 0) throw new UsageError(`${from} names no origin`);
  return origins.map((o) => {
    const normalized = normalizeOrigin(o);
    if (!normalized) {
      throw new UsageError(
        `Invalid origin "${o}" in ${from} (use scheme://host[:port], for example https://example.org, or *)`,
      );
    }
    return normalized;
  });
}

function parseInterface(text: string, from: string): string {
  if (!isIPv4(text))
    throw new UsageError(`Invalid interface "${text}" in ${from} (use the IPv4 address of the interface)`);
  return text;
}

function parseLogLevel(text: string, from: string): LogLevel {
  if (!(LOG_LEVELS as readonly string[]).includes(text)) {
    throw new UsageError(`Invalid log level "${text}" in ${from} (use ${LOG_LEVELS.join(", ")})`);
  }
  return text as LogLevel;
}

const OPTIONS = {
  port: { type: "string" },
  host: { type: "string" },
  "allow-origin": { type: "string", multiple: true },
  "allow-host": { type: "string", multiple: true },
  interface: { type: "string" },
  refresh: { type: "string" },
  "stale-after": { type: "string" },
  "expire-after": { type: "string" },
  fake: { type: "string" },
  "log-level": { type: "string" },
  "json-logs": { type: "boolean" },
  duration: { type: "string" },
  json: { type: "boolean" },
  version: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

const SERVE_ONLY = ["port", "host", "allow-origin", "allow-host", "refresh", "stale-after", "expire-after"];
const SCAN_ONLY = ["duration", "json"];

/** Parses the command line and the environment (§9). Throws UsageError. */
export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = {}): Command {
  let parsed;
  try {
    parsed = nodeParseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) return { command: "help" };
  if (values.version) return { command: "version" };

  if (positionals.length > 1) throw new UsageError(`Unexpected argument "${positionals[1]}"`);
  const command = positionals[0] ?? "serve";
  if (command !== "serve" && command !== "scan") throw new UsageError(`Unknown command "${command}"`);

  const given = Object.keys(values);
  const wrong = given.find((o) => (command === "serve" ? SCAN_ONLY : SERVE_ONLY).includes(o));
  if (wrong) throw new UsageError(`The option --${wrong} is not available for "${command}"`);

  const envValue = (name: string) => {
    const v = env[name];
    return v === undefined || v === "" ? undefined : v;
  };

  const ifaceText = values.interface ?? envValue("AGAMA_DISCOVERY_INTERFACE");
  const ifaceFrom = values.interface !== undefined ? "--interface" : "AGAMA_DISCOVERY_INTERFACE";
  const levelText = values["log-level"] ?? envValue("AGAMA_DISCOVERY_LOG_LEVEL");
  const levelFrom = values["log-level"] !== undefined ? "--log-level" : "AGAMA_DISCOVERY_LOG_LEVEL";
  if (values.fake !== undefined && values.fake === "") throw new UsageError("--fake needs a file name");
  if (values.fake !== undefined && values.interface !== undefined) {
    throw new UsageError("--fake and --interface cannot be used together");
  }
  const common: CommonConfig = {
    interface: ifaceText === undefined ? undefined : parseInterface(ifaceText, ifaceFrom),
    fake: values.fake,
    logLevel: levelText === undefined ? "info" : parseLogLevel(levelText, levelFrom),
    jsonLogs: values["json-logs"] ?? false,
  };

  if (command === "scan") {
    const durationMs = values.duration === undefined ? DEFAULT_SCAN_MS : parseDuration(values.duration);
    if (durationMs < MIN_SCAN_MS || durationMs > MAX_SCAN_MS) {
      throw new UsageError("--duration must be between 1s and 30s");
    }
    return { command, ...common, durationMs, json: values.json ?? false };
  }

  const portText = values.port ?? envValue("AGAMA_DISCOVERY_PORT");
  const port =
    portText === undefined
      ? DEFAULT_PORT
      : parsePort(portText, values.port !== undefined ? "--port" : "AGAMA_DISCOVERY_PORT");
  const host = values.host ?? envValue("AGAMA_DISCOVERY_HOST");
  const originsEnv = envValue("AGAMA_DISCOVERY_ORIGINS");
  const allowOrigins = values["allow-origin"]
    ? parseOrigins(values["allow-origin"], "--allow-origin")
    : originsEnv !== undefined
      ? parseOrigins(originsEnv.split(","), "AGAMA_DISCOVERY_ORIGINS")
      : DEFAULT_ORIGINS;
  const allowHosts = (values["allow-host"] ?? []).map((h) => {
    if (!/^[a-z0-9.-]+$|^\[[0-9a-f:.]+\]$/i.test(h)) throw new UsageError(`Invalid host name "${h}" in --allow-host`);
    return h;
  });
  const refreshMs = values.refresh === undefined ? 60_000 : parseDuration(values.refresh);
  if (refreshMs < MIN_REFRESH_MS) throw new UsageError("--refresh must be at least 10s");
  const staleAfterMs = values["stale-after"] === undefined ? 150_000 : parseDuration(values["stale-after"]);
  const expireAfterMs = values["expire-after"] === undefined ? 600_000 : parseDuration(values["expire-after"]);
  if (staleAfterMs <= 0) throw new UsageError("--stale-after must be greater than 0");
  if (expireAfterMs < staleAfterMs) throw new UsageError("--expire-after must not be shorter than --stale-after");

  return {
    command,
    ...common,
    port,
    host,
    allowOrigins,
    allowHosts,
    refreshMs,
    staleAfterMs,
    expireAfterMs,
  };
}
