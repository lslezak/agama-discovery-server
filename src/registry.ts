import { EventEmitter } from "node:events";
import {
  type Instance,
  type InstanceState,
  type Observation,
  describeAddresses,
  hostnameOf,
  instanceId,
  normalizeAddress,
  normalizeHost,
  urlFor,
  HTTPS_PORT,
} from "./model.js";
import { type Logger, silentLogger } from "./log.js";

export type LostReason = "goodbye" | "expired";

export interface RegistryEvents {
  found: [instance: Instance];
  updated: [instance: Instance, previous: Instance];
  lost: [instance: Instance, reason: LostReason];
}

export interface RegistryOptions {
  staleAfterMs: number;
  expireAfterMs: number;
  /** Apply the staleness rules (§4.4). Off for the fake source (§9.3). */
  timers?: boolean;
  maxInstances?: number;
  now?: () => number;
  logger?: Logger;
}

export const MAX_INSTANCES = 1000;

interface Entry {
  id: string;
  name: string;
  host: string;
  port: number;
  txt: Record<string, string>;
  state: InstanceState;
  firstSeen: number;
  lastSeen: number;
  /** Address → when it was last reported. Map order is the order first seen. */
  addresses: Map<string, number>;
}

/** The current list of instances (§4.4). */
export class Registry extends EventEmitter<RegistryEvents> {
  readonly staleAfterMs: number;
  readonly expireAfterMs: number;
  readonly timers: boolean;
  private readonly maxInstances: number;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly entries = new Map<string, Entry>();
  private limitWarned = false;

  constructor(options: RegistryOptions) {
    super();
    this.staleAfterMs = options.staleAfterMs;
    this.expireAfterMs = options.expireAfterMs;
    this.timers = options.timers ?? true;
    this.maxInstances = options.maxInstances ?? MAX_INSTANCES;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? silentLogger;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Merges an observation (§4.4). */
  observe(observation: Observation): void {
    const id = instanceId(observation.name);
    const now = this.now();
    const host = observation.host ? normalizeHost(observation.host) : undefined;
    const addresses = [
      ...new Set(observation.addresses.map(normalizeAddress).filter((a): a is string => a !== undefined)),
    ];

    const entry = this.entries.get(id);
    if (!entry) {
      if (!host || addresses.length === 0) return;
      if (this.entries.size >= this.maxInstances) {
        if (!this.limitWarned) {
          this.logger.warn(`The instance limit (${this.maxInstances}) is reached; further instances are ignored.`);
          this.limitWarned = true;
        }
        return;
      }
      const created: Entry = {
        id,
        name: observation.name,
        host,
        port: observation.port ?? HTTPS_PORT,
        txt: { ...observation.txt },
        state: "active",
        firstSeen: now,
        lastSeen: now,
        addresses: new Map(addresses.map((a) => [a, now])),
      };
      this.entries.set(id, created);
      this.emit("found", this.toInstance(created));
      return;
    }

    const previous = this.toInstance(entry);
    entry.lastSeen = now;
    entry.state = "active";
    if (host) entry.host = host;
    if (observation.port !== undefined) entry.port = observation.port;
    if (observation.txt) entry.txt = { ...observation.txt };
    if (observation.complete && addresses.length > 0) {
      for (const a of entry.addresses.keys()) if (!addresses.includes(a)) entry.addresses.delete(a);
    }
    for (const a of addresses) entry.addresses.set(a, now);
    if (this.timers) this.ageAddresses(entry);
    this.emitIfChanged(entry, previous);
  }

  /** Removes an instance after its goodbye. */
  goodbye(name: string): void {
    const id = instanceId(name);
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.emit("lost", this.toInstance(entry), "goodbye");
  }

  /** Applies the time-based rules: stale after `staleAfterMs`, removed after `expireAfterMs`. */
  tick(): void {
    if (!this.timers) return;
    const now = this.now();
    for (const entry of [...this.entries.values()]) {
      const silence = now - entry.lastSeen;
      if (silence >= this.expireAfterMs) {
        this.entries.delete(entry.id);
        this.emit("lost", this.toInstance(entry), "expired");
      } else if (silence >= this.staleAfterMs && entry.state === "active") {
        this.setState(entry, "stale");
      }
    }
  }

  /** Marks the instances not heard of since `since` as stale (the non-responders of a scan, §4.3). */
  markStaleSince(since: number): void {
    if (!this.timers) return;
    for (const entry of this.entries.values()) {
      if (entry.lastSeen < since && entry.state === "active") this.setState(entry, "stale");
    }
  }

  get(id: string): Instance | undefined {
    const entry = this.entries.get(id);
    return entry && this.toInstance(entry);
  }

  /** All instances, sorted by hostname, then id (§5.4). */
  list(): Instance[] {
    return [...this.entries.values()]
      .map((e) => this.toInstance(e))
      .sort((a, b) => compare(a.hostname.toLowerCase(), b.hostname.toLowerCase()) || compare(a.id, b.id));
  }

  /**
   * Drops addresses that were not reported for `staleAfterMs` while others
   * were (§4.4). Comparing with the newest address, not the clock, keeps the
   * last known addresses of an instance that went silent.
   */
  private ageAddresses(entry: Entry): void {
    const newest = Math.max(...entry.addresses.values());
    for (const [address, seen] of entry.addresses) {
      if (newest - seen > this.staleAfterMs) entry.addresses.delete(address);
    }
  }

  private setState(entry: Entry, state: InstanceState): void {
    const previous = this.toInstance(entry);
    entry.state = state;
    this.emitIfChanged(entry, previous);
  }

  private emitIfChanged(entry: Entry, previous: Instance): void {
    const current = this.toInstance(entry);
    if (significant(current) !== significant(previous)) this.emit("updated", current, previous);
  }

  private toInstance(entry: Entry): Instance {
    return {
      id: entry.id,
      name: entry.name,
      host: entry.host,
      hostname: hostnameOf(entry.host),
      port: entry.port,
      url: urlFor(entry.host, entry.port),
      addresses: describeAddresses(entry.addresses.keys()),
      txt: Object.fromEntries(Object.entries(entry.txt).sort(([a], [b]) => compare(a, b))),
      state: entry.state,
      firstSeen: new Date(entry.firstSeen).toISOString(),
      lastSeen: new Date(entry.lastSeen).toISOString(),
    };
  }
}

/** Everything except `lastSeen`: a change here is worth an `instanceUpdated` event. */
function significant(instance: Instance): string {
  const { lastSeen: _lastSeen, ...rest } = instance;
  return JSON.stringify(rest);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
