import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { type Observation, HTTPS_PORT, instanceId, normalizeAddress, normalizeHost } from "../model.js";
import { type Logger, silentLogger } from "../log.js";
import { DiscoverySource } from "./source.js";

export class FakeFileError extends Error {}

/** Parses and validates the content of a fake file (§9.3). */
export function parseFakeFile(text: string): Observation[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new FakeFileError(`invalid JSON: ${(e as Error).message}`);
  }
  if (!isObject(data) || !Array.isArray(data.instances)) {
    throw new FakeFileError('expected an object with an "instances" array');
  }
  const seen = new Set<string>();
  return data.instances.map((item: unknown, i: number) => {
    const where = `instances[${i}]`;
    if (!isObject(item)) throw new FakeFileError(`${where}: expected an object`);
    const { name, host, port, addresses, txt } = item;
    if (typeof name !== "string" || name.trim() === "") {
      throw new FakeFileError(`${where}.name: expected a non-empty string`);
    }
    if (typeof host !== "string" || normalizeHost(host.trim()) === "") {
      throw new FakeFileError(`${where}.host: expected a non-empty string`);
    }
    if (port !== undefined && (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535)) {
      throw new FakeFileError(`${where}.port: expected an integer from 1 to 65535`);
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new FakeFileError(`${where}.addresses: expected a non-empty array of IP addresses`);
    }
    const normalized = addresses.map((a: unknown, j: number) => {
      const n = typeof a === "string" ? normalizeAddress(a) : undefined;
      if (!n) throw new FakeFileError(`${where}.addresses[${j}]: not an IP address`);
      return n;
    });
    if (txt !== undefined) {
      if (!isObject(txt) || !Object.values(txt).every((v) => typeof v === "string")) {
        throw new FakeFileError(`${where}.txt: expected an object with string values`);
      }
    }
    const id = instanceId(name);
    if (seen.has(id)) throw new FakeFileError(`${where}.name: duplicate name "${name}"`);
    seen.add(id);
    return {
      name,
      host: normalizeHost(host.trim()),
      port: (port as number | undefined) ?? HTTPS_PORT,
      addresses: normalized,
      txt: (txt as Record<string, string> | undefined) ?? {},
      complete: true,
    };
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface FakeSourceOptions {
  logger?: Logger;
  /** Delay to let editors finish writing before the file is read again. */
  debounceMs?: number;
}

/** Reads observations from a JSON file instead of the network (§9.3). */
export class FakeSource extends DiscoverySource {
  readonly kind = "fake";
  readonly file: string;
  private readonly logger: Logger;
  private readonly debounceMs: number;
  private current = new Map<string, Observation>();
  private lastText: string | undefined;
  private watcher: FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private loaded = false;

  constructor(file: string, options: FakeSourceOptions = {}) {
    super();
    this.file = resolve(file);
    this.logger = options.logger ?? silentLogger;
    this.debounceMs = options.debounceMs ?? 50;
  }

  /** Reads and validates the file. Throws a FakeFileError when it is not valid. */
  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (e) {
      throw new FakeFileError(`cannot read ${this.file}: ${(e as Error).message}`);
    }
    this.apply(text, false);
    this.loaded = true;
  }

  async start(): Promise<void> {
    if (!this.loaded) await this.load();
    for (const observation of this.current.values()) this.emit("observation", observation);
    this.setState({ ready: true });
    this.watcher = watch(dirname(this.file), (_event, filename) => {
      if (filename && filename !== basename(this.file)) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.reload(), this.debounceMs);
    });
    this.watcher.on("error", (e) => this.logger.warn(`Cannot watch the fake file: ${e.message}`));
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.watcher?.close();
    this.watcher = undefined;
  }

  /** "Answers" the query: every fake instance is seen again. */
  query(): void {
    for (const observation of this.current.values()) this.emit("observation", observation);
  }

  private async reload(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (e) {
      // Editors may replace the file in steps; the next change event reloads it.
      this.logger.debug(`Cannot read the fake file: ${(e as Error).message}`);
      return;
    }
    if (!this.watcher) return;
    try {
      this.apply(text, true);
    } catch (e) {
      this.logger.error(`Invalid fake file ${this.file}: ${(e as Error).message}. Keeping the last valid content.`);
    }
  }

  private apply(text: string, emit: boolean): void {
    if (text === this.lastText) return;
    const observations = parseFakeFile(text);
    this.lastText = text;
    const next = new Map(observations.map((o) => [instanceId(o.name), o]));
    const previous = this.current;
    this.current = next;
    if (!emit) return;
    this.logger.debug(`Fake file reloaded: ${next.size} instance(s)`);
    for (const [id, o] of previous) if (!next.has(id)) this.emit("goodbye", o.name);
    for (const [id, o] of next) {
      if (JSON.stringify(previous.get(id)) !== JSON.stringify(o)) this.emit("observation", o);
    }
  }
}
