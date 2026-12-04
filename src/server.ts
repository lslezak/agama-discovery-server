import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DiscoverySource } from "./discovery/source.js";
import { EventHub } from "./events.js";
import { AccessPolicy, isLoopbackHost } from "./http/cors.js";
import { type ServerContext, createRequestHandler } from "./http/routes.js";
import { type Logger, silentLogger } from "./log.js";
import { QUERY_NAME } from "./model.js";
import { Registry } from "./registry.js";
import { Scanner } from "./scanner.js";
import { VERSION } from "./version.js";

export const DEFAULT_PORT = 9580;
/** Default allowed origins: the official Agama Dashboard (§8.3, decision 2). */
export const DEFAULT_ORIGINS = ["https://lslezak.github.io"];

export interface DiscoveryServerOptions {
  source: DiscoverySource;
  port?: number;
  /** Listening address; undefined listens on 127.0.0.1 and ::1 (§8.2). */
  host?: string;
  allowOrigins?: string[];
  allowHosts?: string[];
  refreshMs?: number;
  staleAfterMs?: number;
  expireAfterMs?: number;
  logger?: Logger;
  /** For tests. */
  keepaliveMs?: number;
  scanRateLimitMs?: number;
  maxConnections?: number;
  tickMs?: number;
}

/** A listen error with the address that failed. */
export class ListenError extends Error {
  constructor(
    readonly code: string | undefined,
    readonly address: string,
    message: string,
  ) {
    super(message);
  }
}

/** The whole server: discovery source, registry, scans, HTTP API and WebSocket events. */
export class DiscoveryServer {
  readonly registry: Registry;
  readonly scanner: Scanner;
  readonly policy: AccessPolicy;
  readonly source: DiscoverySource;
  private readonly options: DiscoveryServerOptions;
  private readonly logger: Logger;
  private readonly servers: Server[] = [];
  private readonly context: ServerContext;
  private events: EventHub | undefined;
  private ticker: NodeJS.Timeout | undefined;
  private boundPort = 0;
  private stopping: Promise<void> | undefined;

  constructor(options: DiscoveryServerOptions) {
    this.options = options;
    this.source = options.source;
    this.logger = options.logger ?? silentLogger;
    const fake = options.source.kind === "fake";
    this.registry = new Registry({
      staleAfterMs: options.staleAfterMs ?? 150_000,
      expireAfterMs: options.expireAfterMs ?? 600_000,
      timers: !fake,
      logger: this.logger,
    });
    this.scanner = new Scanner(this.source, this.registry, { rateLimitMs: options.scanRateLimitMs });
    this.policy = new AccessPolicy({
      allowOrigins: options.allowOrigins ?? DEFAULT_ORIGINS,
      allowHosts: options.allowHosts,
      listenHost: options.host,
    });
    this.context = {
      version: VERSION,
      startedAt: new Date().toISOString(),
      query: QUERY_NAME,
      refreshMs: options.refreshMs ?? 60_000,
      source: this.source,
      registry: this.registry,
      scanner: this.scanner,
      policy: this.policy,
      logger: this.logger,
      baseUrl: () => this.baseUrl,
    };
    this.source.on("observation", (o) => this.registry.observe(o));
    this.source.on("goodbye", (name) => this.registry.goodbye(name));
  }

  get port(): number {
    return this.boundPort;
  }

  /** The URL for people and clients, e.g. http://localhost:9580 */
  get baseUrl(): string {
    const host = this.options.host;
    if (host === undefined || isLoopbackHost(host)) return `http://localhost:${this.boundPort}`;
    return `http://${host.includes(":") ? `[${host}]` : host}:${this.boundPort}`;
  }

  /** Listens, then starts discovery. Throws a ListenError when the port cannot be bound. */
  async start(): Promise<void> {
    await this.listen();
    await this.startDiscovery();
  }

  /** Binds the HTTP server(s) and accepts requests. Throws a ListenError when the port cannot be bound. */
  async listen(): Promise<void> {
    const port = this.options.port ?? DEFAULT_PORT;
    if (this.options.host !== undefined) {
      this.boundPort = await this.listenOn(this.options.host, port);
    } else {
      this.boundPort = await this.listenOn("127.0.0.1", port);
      try {
        await this.listenOn("::1", this.boundPort);
      } catch (e) {
        // Another program on [::1] would get the requests for "localhost".
        if ((e as ListenError).code === "EADDRINUSE") {
          await this.closeServers();
          throw e;
        }
        this.logger.debug(`Listening on 127.0.0.1 only: ${(e as Error).message}`);
      }
    }
    this.policy.setPort(this.boundPort);
    this.events = new EventHub(this.context, {
      keepaliveMs: this.options.keepaliveMs,
      maxConnections: this.options.maxConnections,
    });
    for (const server of this.servers) {
      server.on("upgrade", (req, socket, head) => this.events?.handleUpgrade(req, socket, head));
    }
  }

  /** Starts the discovery source and the staleness timer. */
  async startDiscovery(): Promise<void> {
    this.ticker = setInterval(() => this.registry.tick(), this.options.tickMs ?? 1000);
    await this.source.start();
  }

  /** Stops everything: WebSockets (1001), HTTP servers, discovery. */
  stop(): Promise<void> {
    this.stopping ??= this.doStop();
    return this.stopping;
  }

  private async doStop(): Promise<void> {
    clearInterval(this.ticker);
    this.scanner.stop();
    await this.events?.close();
    await Promise.all([this.closeServers(), this.source.stop()]);
  }

  private async closeServers(): Promise<void> {
    await Promise.all(
      this.servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
    this.servers.length = 0;
  }

  private listenOn(host: string, port: number): Promise<number> {
    const server = createServer(createRequestHandler(this.context));
    server.headersTimeout = 10_000;
    server.requestTimeout = 60_000;
    return new Promise((resolve, reject) => {
      server.once("error", (e: NodeJS.ErrnoException) => {
        const where = `${host.includes(":") ? `[${host}]` : host}:${port}`;
        reject(new ListenError(e.code, where, `Cannot listen on ${where}: ${e.message}`));
      });
      server.listen({ host, port, ipv6Only: host === "::1" }, () => {
        server.removeAllListeners("error");
        server.on("error", (e) => this.logger.error(`HTTP server error: ${e.message}`));
        this.servers.push(server);
        resolve((server.address() as AddressInfo).port);
      });
    });
  }
}
