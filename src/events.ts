import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { STATUS_CODES } from "node:http";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { SourceState } from "./discovery/source.js";
import type { Instance } from "./model.js";
import { API_VERSION, type ServerContext, problemBody, snapshot } from "./http/routes.js";
import type { LostReason } from "./registry.js";
import { DEFAULT_SCAN_MS, checkDuration, type ScanResult, type ScanStarted } from "./scanner.js";

export const EVENTS_PATH = "/api/v1/events";
export const MAX_CONNECTIONS = 32;
export const MAX_MESSAGE_BYTES = 4096;
export const KEEPALIVE_MS = 25_000;
/** A client whose unsent data grows beyond this is too slow and gets disconnected. */
const MAX_BUFFERED_BYTES = 1024 * 1024;

export interface EventHubOptions {
  maxConnections?: number;
  keepaliveMs?: number;
}

interface Client {
  ws: WebSocket;
  seq: number;
  alive: boolean;
}

/** The WebSocket event stream (§6). */
export class EventHub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  private readonly clients = new Set<Client>();
  private readonly maxConnections: number;
  private readonly keepalive: NodeJS.Timeout;
  private readonly detach: (() => void)[] = [];
  private pending = 0;
  private closing = false;

  constructor(
    private readonly ctx: ServerContext,
    options: EventHubOptions = {},
  ) {
    this.maxConnections = options.maxConnections ?? MAX_CONNECTIONS;
    this.keepalive = setInterval(() => this.sendKeepalive(), options.keepaliveMs ?? KEEPALIVE_MS);

    const on = <T extends unknown[]>(
      emitter: {
        on(event: string, fn: (...args: T) => void): unknown;
        off(event: string, fn: (...args: T) => void): unknown;
      },
      event: string,
      fn: (...args: T) => void,
    ) => {
      emitter.on(event, fn);
      this.detach.push(() => emitter.off(event, fn));
    };
    on(ctx.registry, "found", (instance: Instance) => this.broadcast({ type: "instanceFound", instance }));
    on(ctx.registry, "updated", (instance: Instance) => this.broadcast({ type: "instanceUpdated", instance }));
    on(ctx.registry, "lost", (instance: Instance, reason: LostReason) =>
      this.broadcast({ type: "instanceLost", id: instance.id, reason }),
    );
    on(ctx.scanner, "started", ({ durationMs, requester }: ScanStarted) => {
      for (const client of this.clients) {
        this.send(client, { type: "scanStarted", durationMs, requestedBy: requester === client ? "this" : "other" });
      }
    });
    on(ctx.scanner, "finished", (result: ScanResult) => this.broadcast(scanFinished(result)));
    on(ctx.source, "state", (state: SourceState) =>
      this.broadcast({
        type: "mdnsState",
        mdnsReady: state.ready,
        problem: state.ready ? null : (state.problem ?? null),
      }),
    );
  }

  get connectionCount(): number {
    return this.clients.size;
  }

  /** Handles an HTTP upgrade request (§6.1). */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const refuse = (status: number, detail: string) => {
      this.ctx.logger.debug(`Refused a WebSocket upgrade: ${status} ${detail}`);
      const body = problemBody(status, detail);
      socket.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n` +
          "Connection: close\r\n" +
          "Content-Type: application/problem+json; charset=utf-8\r\n" +
          `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
    };
    socket.on("error", () => socket.destroy());

    if (this.closing) return refuse(503, "The server is shutting down.");
    if (!this.ctx.policy.isHostAllowed(req.headers.host)) {
      return refuse(421, "This server does not answer for this Host. Use http://localhost.");
    }
    let path: string;
    try {
      path = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      return refuse(400, "Invalid request target.");
    }
    if (path !== EVENTS_PATH) return refuse(404, `There is no WebSocket endpoint at ${path}.`);
    if (req.method !== "GET") return refuse(405, `Method ${req.method} is not allowed here.`);
    // Browsers always send Origin; a missing one means a script or a test. The server's own
    // origin is the status page.
    const origin = req.headers.origin;
    const policy = this.ctx.policy;
    if (origin !== undefined && !policy.isOriginAllowed(origin) && !policy.isSameOrigin(origin, req.headers.host)) {
      return refuse(403, `The origin ${origin} is not allowed to use this server.`);
    }
    if (this.clients.size + this.pending >= this.maxConnections) {
      return refuse(503, `Too many connections (at most ${this.maxConnections}).`);
    }

    this.pending++;
    let settled = false;
    const settle = () => {
      if (!settled) this.pending--;
      settled = true;
    };
    socket.once("close", settle);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      settle();
      this.accept(ws);
    });
  }

  /** Closes every connection with 1001 "going away" (§6.4). */
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.keepalive);
    for (const detach of this.detach) detach();
    const closed = [...this.clients].map(
      (client) =>
        new Promise<void>((resolve) => {
          if (client.ws.readyState === WebSocket.CLOSED) return resolve();
          const timer = setTimeout(() => {
            client.ws.terminate();
            resolve();
          }, 1000);
          client.ws.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
          client.ws.close(1001, "Server shutting down");
        }),
    );
    await Promise.all(closed);
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private accept(ws: WebSocket): void {
    const client: Client = { ws, seq: 0, alive: true };
    if (this.closing) {
      ws.close(1001, "Server shutting down");
      return;
    }
    this.clients.add(client);
    const state = this.ctx.source.state;
    this.send(client, {
      type: "hello",
      apiVersion: API_VERSION,
      version: this.ctx.version,
      source: this.ctx.source.kind,
      mdnsReady: state.ready,
      ...(state.ready || !state.problem ? {} : { problem: state.problem }),
      ...snapshot(this.ctx),
    });
    ws.on("pong", () => (client.alive = true));
    ws.on("message", (data, isBinary) => this.onMessage(client, data, isBinary));
    ws.on("close", () => this.clients.delete(client));
    ws.on("error", (e) => this.ctx.logger.debug(`WebSocket error: ${e.message}`));
  }

  private onMessage(client: Client, data: RawData, isBinary: boolean): void {
    const error = (detail: string) => this.send(client, { type: "error", detail });
    if (isBinary) return error("Binary messages are not supported; send JSON text.");
    let message: unknown;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return error("The message is not valid JSON.");
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      return error("The message must be a JSON object with a type.");
    }
    const { type, durationMs } = message as { type?: unknown; durationMs?: unknown };
    if (type !== "scan") return error(`Unknown message type ${JSON.stringify(type ?? null)}.`);
    const invalid = checkDuration(durationMs);
    if (invalid) return error(invalid);
    this.ctx.scanner
      .scan((durationMs as number | undefined) ?? DEFAULT_SCAN_MS, client)
      .then((result) => {
        // A rate-limited request does not start a scan; only the requester learns the result.
        if (result.cached) this.send(client, scanFinished(result));
      })
      .catch((e: Error) => this.ctx.logger.error(`Scan failed: ${e.message}`));
  }

  private broadcast(message: Record<string, unknown>): void {
    for (const client of this.clients) this.send(client, message);
  }

  private send(client: Client, message: Record<string, unknown>): void {
    const { ws } = client;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.ctx.logger.warn("Disconnecting a WebSocket client that does not read its messages.");
      ws.terminate();
      return;
    }
    const { type, ...rest } = message;
    ws.send(JSON.stringify({ type, seq: client.seq++, ...rest }));
  }

  private sendKeepalive(): void {
    const time = new Date().toISOString();
    for (const client of this.clients) {
      // Pings find dead TCP peers; the keepalive message is for browsers, which hide pings.
      if (!client.alive) {
        client.ws.terminate();
        continue;
      }
      client.alive = false;
      if (client.ws.readyState === WebSocket.OPEN) client.ws.ping();
      this.send(client, { type: "keepalive", time });
    }
  }
}

function scanFinished(result: ScanResult): Record<string, unknown> {
  return {
    type: "scanFinished",
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    count: result.instances.length,
    cached: result.cached,
  };
}
