import { STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import type { DiscoverySource } from "../discovery/source.js";
import type { Logger } from "../log.js";
import type { Instance } from "../model.js";
import type { Registry } from "../registry.js";
import { type Scanner, DEFAULT_SCAN_MS, checkDuration } from "../scanner.js";
import type { AccessPolicy } from "./cors.js";
import { STATUS_PAGE_CSP, renderStatusPage } from "./statusPage.js";

export const API_VERSION = 1;
export const SERVICE_NAME = "agama-discovery-server";
export const MAX_BODY_BYTES = 4096;

export interface ServerContext {
  version: string;
  startedAt: string;
  query: string;
  refreshMs: number;
  source: DiscoverySource;
  registry: Registry;
  scanner: Scanner;
  policy: AccessPolicy;
  logger: Logger;
  /** Base URL for people, e.g. http://localhost:9580 */
  baseUrl(): string;
}

export interface InfoResponse {
  service: string;
  version: string;
  apiVersion: number;
  startedAt: string;
  source: "mdns" | "fake";
  query: string;
  refreshSeconds: number;
  staleAfterSeconds: number;
  expireAfterSeconds: number;
  mdnsReady: boolean;
  problem?: string;
}

export interface InstancesResponse {
  instances: Instance[];
  scanning: boolean;
  lastScan: string | null;
}

export function info(ctx: ServerContext): InfoResponse {
  const state = ctx.source.state;
  return {
    service: SERVICE_NAME,
    version: ctx.version,
    apiVersion: API_VERSION,
    startedAt: ctx.startedAt,
    source: ctx.source.kind,
    query: ctx.query,
    refreshSeconds: ctx.refreshMs / 1000,
    staleAfterSeconds: ctx.registry.staleAfterMs / 1000,
    expireAfterSeconds: ctx.registry.expireAfterMs / 1000,
    mdnsReady: state.ready,
    ...(state.ready || !state.problem ? {} : { problem: state.problem }),
  };
}

export function snapshot(ctx: ServerContext): InstancesResponse {
  return { instances: ctx.registry.list(), scanning: ctx.scanner.scanning, lastScan: ctx.scanner.lastScan };
}

const COMMON_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export class HttpError extends Error {
  constructor(
    readonly status: number,
    detail: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(detail);
  }
}

export function send(
  res: ServerResponse,
  status: number,
  body: string,
  contentType: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    ...COMMON_HEADERS,
    "Content-Type": contentType,
    "Content-Length": String(Buffer.byteLength(body)),
    ...headers,
  });
  res.end(body);
}

export function sendJson(res: ServerResponse, status: number, data: unknown, headers?: Record<string, string>): void {
  send(res, status, JSON.stringify(data), "application/json; charset=utf-8", headers);
}

/** Problem Details (RFC 9457). */
export function problemBody(status: number, detail: string): string {
  return JSON.stringify({ type: "about:blank", title: STATUS_CODES[status] ?? "Error", status, detail });
}

export function sendProblem(res: ServerResponse, status: number, detail: string, headers?: Record<string, string>) {
  send(res, status, problemBody(status, detail), "application/problem+json; charset=utf-8", headers);
}

type Handler = (ctx: ServerContext, req: IncomingMessage, res: ServerResponse, body: Buffer) => Promise<void> | void;

interface Route {
  methods: string[];
  handler: Handler;
}

const statusPage: Handler = (ctx, req, res) => {
  const state = ctx.source.state;
  const html = renderStatusPage({
    version: ctx.version,
    origins: ctx.policy.describeOrigins(),
    source: ctx.source.kind,
    query: ctx.query,
    mdnsReady: state.ready,
    problem: state.problem,
    baseUrl: ctx.baseUrl(),
    ...snapshot(ctx),
  });
  send(res, 200, html, "text/html; charset=utf-8", {
    ...ctx.policy.corsHeaders(req),
    "Content-Security-Policy": STATUS_PAGE_CSP,
  });
};

const scan: Handler = async (ctx, req, res, body) => {
  let durationMs = DEFAULT_SCAN_MS;
  const text = body.toString("utf8").trim();
  if (text !== "") {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new HttpError(400, "The request body is not valid JSON.");
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new HttpError(400, "The request body must be a JSON object.");
    }
    const value = (data as { durationMs?: unknown }).durationMs;
    const error = checkDuration(value);
    if (error) throw new HttpError(400, error);
    if (value !== undefined) durationMs = value as number;
  }
  const result = await ctx.scanner.scan(durationMs, "http");
  sendJson(res, 200, result, ctx.policy.corsHeaders(req));
};

export const ROUTES: Record<string, Route> = {
  "/": { methods: ["GET", "HEAD"], handler: statusPage },
  "/api/v1/info": {
    methods: ["GET", "HEAD"],
    handler: (ctx, req, res) => sendJson(res, 200, info(ctx), ctx.policy.corsHeaders(req)),
  },
  "/api/v1/instances": {
    methods: ["GET", "HEAD"],
    handler: (ctx, req, res) => sendJson(res, 200, snapshot(ctx), ctx.policy.corsHeaders(req)),
  },
  "/api/v1/scan": { methods: ["POST"], handler: scan },
  "/api/v1/events": {
    methods: ["GET"],
    handler: () => {
      throw new HttpError(426, "This endpoint needs a WebSocket upgrade.", {
        Connection: "Upgrade",
        Upgrade: "websocket",
      });
    },
  },
};

/** Reads the body up to `limit` bytes. Returns undefined when it is larger. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const length = Number(req.headers["content-length"] ?? 0);
  if (length > limit) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!done) resolve(Buffer.concat(chunks));
      done = true;
    });
    req.on("error", reject);
  });
}

/** The node:http request handler: Host check, CORS, limits and routing (§5, §8). */
export function createRequestHandler(ctx: ServerContext) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const cors = ctx.policy.corsHeaders(req);
    try {
      if (!ctx.policy.isHostAllowed(req.headers.host)) {
        ctx.logger.debug(`Refused a request with the Host header "${req.headers.host ?? ""}"`);
        throw new HttpError(421, "This server does not answer for this Host. Use http://localhost.");
      }
      let path: string;
      try {
        path = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        throw new HttpError(400, "Invalid request target.");
      }
      const body = await readBody(req, MAX_BODY_BYTES);
      if (body === undefined) {
        throw new HttpError(413, `Request bodies are limited to ${MAX_BODY_BYTES} bytes.`, { Connection: "close" });
      }
      const route = ROUTES[path];
      if (!route) throw new HttpError(404, `There is no resource at ${path}.`);
      const method = req.method ?? "GET";
      const allow = [...route.methods, "OPTIONS"].join(", ");
      if (method === "OPTIONS") {
        res.writeHead(204, { ...COMMON_HEADERS, Allow: allow, ...ctx.policy.preflightHeaders(req) });
        res.end();
        return;
      }
      if (!route.methods.includes(method)) {
        throw new HttpError(405, `Method ${method} is not allowed here.`, { Allow: allow });
      }
      await route.handler(ctx, req, res, body);
    } catch (e) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpError) {
        sendProblem(res, e.status, e.message, { ...cors, ...e.headers });
      } else {
        ctx.logger.error(`Request ${req.method} ${req.url} failed: ${(e as Error).stack ?? String(e)}`);
        sendProblem(res, 500, "Internal server error.", cors);
      }
    }
  };
}
