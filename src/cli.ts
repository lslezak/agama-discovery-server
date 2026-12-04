import "./nodeCheck.js";
import { get } from "node:http";
import { type Command, type ScanConfig, type ServeConfig, USAGE, UsageError, parseArgs } from "./args.js";
import { FakeSource } from "./discovery/fake.js";
import { MdnsSource } from "./discovery/mdns.js";
import type { DiscoverySource, SourceState } from "./discovery/source.js";
import { isLoopbackHost } from "./http/cors.js";
import { SERVICE_NAME } from "./http/routes.js";
import { type Logger, createLogger } from "./log.js";
import { type Instance, QUERY_NAME } from "./model.js";
import { Registry } from "./registry.js";
import { Scanner } from "./scanner.js";
import { DEFAULT_PORT, DiscoveryServer, ListenError } from "./server.js";
import { VERSION } from "./version.js";

export const EXIT_OK = 0;
export const EXIT_LISTEN = 1;
export const EXIT_USAGE = 2;
export const EXIT_NOTHING_FOUND = 3;

const SHUTDOWN_TIMEOUT_MS = 5000;

function time(date = new Date()): string {
  return date.toTimeString().slice(0, 8);
}

function addressList(instance: Instance): string {
  return instance.addresses.map((a) => a.address).join(", ");
}

async function createSource(config: ServeConfig | ScanConfig, logger: Logger): Promise<DiscoverySource> {
  if (config.fake !== undefined) {
    const source = new FakeSource(config.fake, { logger });
    try {
      await source.load();
    } catch (e) {
      throw new UsageError(`Invalid fake file: ${(e as Error).message}`);
    }
    return source;
  }
  return new MdnsSource({
    interface: config.interface,
    refreshMs: config.command === "serve" ? config.refreshMs : undefined,
    continuous: config.command === "serve",
    logger,
  });
}

function describeSource(source: DiscoverySource, config: ServeConfig): string {
  if (source instanceof FakeSource) return `fake instances from ${source.file} (no mDNS traffic)`;
  return `browsing ${QUERY_NAME} ${config.interface ? `on interface ${config.interface}` : "on all interfaces"}`;
}

function mdnsHint(state: SourceState): string {
  return (
    `mDNS is not available: ${state.problem ?? "unknown problem"}\n` +
    "  The server keeps running and retries every 30 s. See the troubleshooting section of the README."
  );
}

/** Asks whatever listens on the port whether it is this service (§8.2). */
function isAlreadyRunning(host: string | undefined, port: number): Promise<boolean> {
  const target = host === undefined || isLoopbackHost(host) || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return new Promise((resolve) => {
    const req = get(
      { host: target, port, path: "/api/v1/info", headers: { Host: `localhost:${port}` }, timeout: 2000 },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk.length < 65536 ? chunk : ""));
        res.on("end", () => {
          try {
            resolve((JSON.parse(body) as { service?: string }).service === SERVICE_NAME);
          } catch {
            resolve(false);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

async function serve(config: ServeConfig, logger: Logger): Promise<number> {
  const source = await createSource(config, logger);
  const server = new DiscoveryServer({
    source,
    port: config.port,
    host: config.host,
    allowOrigins: config.allowOrigins,
    allowHosts: config.allowHosts,
    refreshMs: config.refreshMs,
    staleAfterMs: config.staleAfterMs,
    expireAfterMs: config.expireAfterMs,
    logger,
  });

  try {
    await server.listen();
  } catch (e) {
    if (!(e instanceof ListenError)) throw e;
    if (e.code === "EADDRINUSE") {
      if (await isAlreadyRunning(config.host, config.port)) {
        const url = `http://localhost:${config.port}`;
        logger.print(`Agama discovery server is already running at ${url}`, { msg: "already running", url });
        return EXIT_OK;
      }
      logger.error(`Port ${config.port} is already in use by another program. Choose another one with --port.`);
    } else {
      logger.error(`${e.message}. Choose another port with --port or another address with --host.`);
    }
    return EXIT_LISTEN;
  }

  const base = server.baseUrl;
  const origins = server.policy.describeOrigins();
  const lines = [
    `Agama discovery server ${VERSION}`,
    `  API:      ${base}/api/v1  (status page: ${base}/)`,
    `  Origins:  ${origins}`,
    `  mDNS:     ${describeSource(source, config)}`,
  ];
  if (server.policy.anyOrigin) {
    lines.push("  Warning:  any web page can read this server (--allow-origin *). Use it for testing only.");
  }
  if (!isLoopbackHost(config.host)) {
    lines.push(`  Warning:  listening on ${config.host}: every machine in the network can query this server.`);
  }
  lines.push(
    server.port === DEFAULT_PORT
      ? "Open the Agama Dashboard; it finds this server automatically. Press Ctrl+C to stop."
      : `Set the discovery server address in the Agama Dashboard settings to ${base}. Press Ctrl+C to stop.`,
    "",
  );
  // Handle Ctrl+C before saying "Press Ctrl+C": a signal right after the startup block must stop
  // the server cleanly, not kill it.
  const stopped = new Promise<number>((resolve) => {
    let stopping = false;
    const onSignal = (signal: NodeJS.Signals) => {
      if (stopping) {
        logger.warn(`${signal} again: exiting at once.`);
        resolve(EXIT_OK);
        return;
      }
      stopping = true;
      logger.info("Stopping…");
      setTimeout(() => {
        logger.warn("Shutdown takes too long; exiting anyway.");
        resolve(EXIT_OK);
      }, SHUTDOWN_TIMEOUT_MS).unref();
      server.stop().then(
        () => resolve(EXIT_OK),
        (e: Error) => {
          logger.error(`Shutdown failed: ${e.message}`);
          resolve(EXIT_OK);
        },
      );
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });

  logger.print(lines.join("\n"), {
    msg: "started",
    version: VERSION,
    api: `${base}/api/v1`,
    statusPage: `${base}/`,
    origins: [...(server.policy.anyOrigin ? ["*"] : server.policy.origins)],
    source: source.kind,
    ...(source instanceof FakeSource
      ? { fake: source.file }
      : { query: QUERY_NAME, interface: config.interface ?? "all" }),
    host: config.host ?? "loopback",
  });

  let hostWidth = 13;
  server.registry.on("found", (instance) => {
    hostWidth = Math.max(hostWidth, instance.host.length);
    if (!logger.enabled("info")) return;
    logger.print(`${time()}  found  ${instance.host.padEnd(hostWidth)}  ${addressList(instance)}`, {
      msg: "found",
      id: instance.id,
      host: instance.host,
      url: instance.url,
      addresses: instance.addresses.map((a) => a.address),
    });
  });
  server.registry.on("updated", (instance, previous) => {
    if (instance.state !== previous.state) logger.debug(`${instance.host} is ${instance.state}`, { id: instance.id });
    else logger.debug(`${instance.host} changed: ${addressList(instance)}`, { id: instance.id });
  });
  server.registry.on("lost", (instance, reason) => {
    if (!logger.enabled("info")) return;
    logger.print(`${time()}  lost   ${instance.host.padEnd(hostWidth)}  (${reason})`, {
      msg: "lost",
      id: instance.id,
      host: instance.host,
      reason,
    });
  });
  let wasReady = true;
  source.on("state", (state) => {
    if (!state.ready) logger.warn(mdnsHint(state));
    else if (!wasReady) logger.info("mDNS is available again.");
    wasReady = state.ready;
  });

  await server.startDiscovery();
  if (!source.state.ready) {
    wasReady = false;
    logger.warn(mdnsHint(source.state));
  }
  return stopped;
}

async function scan(config: ScanConfig, logger: Logger): Promise<number> {
  const source = await createSource(config, logger);
  const registry = new Registry({ staleAfterMs: 150_000, expireAfterMs: 600_000, timers: source.kind !== "fake" });
  const scanner = new Scanner(source, registry);
  source.on("observation", (o) => registry.observe(o));
  source.on("goodbye", (name) => registry.goodbye(name));
  await source.start();
  if (!source.state.ready) logger.warn(`mDNS is not available: ${source.state.problem ?? "unknown problem"}`);
  const result = await scanner.scan(config.durationMs);
  await source.stop();

  if (config.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.instances.length === 0) {
    logger.print(`No Agama instances found in ${config.durationMs / 1000} s.`, { msg: "nothing found" });
  } else {
    const rows = [["HOST", "ADDRESSES", "URL"], ...result.instances.map((i) => [i.host, addressList(i), i.url])];
    const widths = [0, 1].map((c) => Math.max(...rows.map((r) => r[c]!.length)));
    const text = rows.map((r) => `${r[0]!.padEnd(widths[0]!)}  ${r[1]!.padEnd(widths[1]!)}  ${r[2]}`.trimEnd());
    if (logger.json) {
      for (const i of result.instances) {
        logger.print("", {
          msg: "instance",
          id: i.id,
          host: i.host,
          url: i.url,
          addresses: i.addresses.map((a) => a.address),
        });
      }
    } else {
      logger.print(text.join("\n"), { msg: "instances" });
    }
  }
  return result.instances.length > 0 ? EXIT_OK : EXIT_NOTHING_FOUND;
}

export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let command: Command;
  try {
    command = parseArgs(argv, env);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    process.stderr.write(`error: ${e.message}\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (command.command === "help") {
    process.stdout.write(
      `agama-discovery-server ${VERSION}: finds Agama installer instances in the local network.\n\n${USAGE}\n`,
    );
    return EXIT_OK;
  }
  if (command.command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return EXIT_OK;
  }
  const logger = createLogger({ level: command.logLevel, json: command.jsonLogs });
  try {
    return command.command === "scan" ? await scan(command, logger) : await serve(command, logger);
  } catch (e) {
    if (e instanceof UsageError) {
      logger.error(e.message);
      return EXIT_USAGE;
    }
    throw e;
  }
}

// Exit once stdout is flushed: writes to pipes are asynchronous on some platforms.
const exit = (code: number) => process.stdout.write("", () => process.exit(code));

main(process.argv.slice(2), process.env).then(
  (code) => exit(code),
  (e: Error) => {
    process.stderr.write(`error: ${e.stack ?? String(e)}\n`);
    process.exit(1);
  },
);
