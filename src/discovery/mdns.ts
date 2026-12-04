import { createSocket } from "node:dgram";
import type { RemoteInfo } from "node:dgram";
import { EventEmitter } from "node:events";
import { networkInterfaces } from "node:os";
import makeMdns from "multicast-dns";
import type { Answer, Packet } from "dns-packet";
import { type Observation, QUERY_NAME, SERVICE_TYPE, normalizeAddress, normalizeHost } from "../model.js";
import { type Logger, silentLogger } from "../log.js";
import { DiscoverySource } from "./source.js";

export const MDNS_GROUP = "224.0.0.251";
export const MDNS_PORT = 5353;

// ---------------------------------------------------------------------------
// Query encoding
// ---------------------------------------------------------------------------

const TYPE_CODES = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33 } as const;
export type QueryType = keyof typeof TYPE_CODES;

export interface QuestionSpec {
  /**
   * The name as labels. Service instance names contain dots inside their
   * first label ("Agama Installer (https://agama.local)"), so a dotted string
   * would be ambiguous. dns-packet splits on every dot, hence the own encoder.
   */
  labels: string[];
  type: QueryType;
}

/** Encodes an mDNS query packet (RFC 6762 §18: id 0, no flags, class IN, QU bit clear). */
export function encodeQuery(questions: QuestionSpec[]): Buffer {
  const parts: Buffer[] = [];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(questions.length, 4);
  parts.push(header);
  for (const q of questions) {
    for (const label of q.labels) {
      const bytes = Buffer.from(label, "utf8");
      if (bytes.length === 0 || bytes.length > 63) throw new Error(`Invalid DNS label "${label}"`);
      parts.push(Buffer.from([bytes.length]), bytes);
    }
    const tail = Buffer.alloc(5);
    tail.writeUInt16BE(TYPE_CODES[q.type], 1);
    tail.writeUInt16BE(1, 3);
    parts.push(tail);
  }
  return Buffer.concat(parts);
}

export function questionKey(q: QuestionSpec): string {
  return `${q.type} ${q.labels.join(".").toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Response processing (pure, fed with decoded packets)
// ---------------------------------------------------------------------------

export interface ProcessResult {
  observations: Observation[];
  /** Names (without the service type) of services that sent a goodbye. */
  goodbyes: string[];
  /** Queries for records the answers lacked (§4.1). */
  followUps: QuestionSpec[];
}

interface Timed {
  expires: number;
  received: number;
}

const SERVICE_SUFFIX = `.${SERVICE_TYPE}`;

function lower(name: string): string {
  return normalizeHost(name).toLowerCase();
}

/** The service instance name without the service type, or undefined for other services. */
export function serviceLabel(fqdn: string): string | undefined {
  const name = normalizeHost(fqdn);
  if (!name.toLowerCase().endsWith(SERVICE_SUFFIX)) return undefined;
  const label = name.slice(0, -SERVICE_SUFFIX.length);
  return label === "" ? undefined : label;
}

function decodeTxt(data: unknown): Record<string, string> {
  const items = Array.isArray(data) ? data : [data];
  const txt: Record<string, string> = {};
  for (const item of items) {
    const text = Buffer.isBuffer(item) ? item.toString("utf8") : typeof item === "string" ? item : "";
    if (text === "") continue;
    const eq = text.indexOf("=");
    const key = eq < 0 ? text : text.slice(0, eq);
    if (key === "" || key in txt) continue;
    txt[key] = eq < 0 ? "" : text.slice(eq + 1);
  }
  return txt;
}

/**
 * Keeps a record cache for the browsed services and turns response packets
 * into observations, goodbyes and follow-up queries.
 */
export class MdnsProcessor {
  /** lower-case service FQDN → label (as announced) */
  private readonly services = new Map<string, Timed & { label: string }>();
  private readonly srv = new Map<string, Timed & { target: string; port: number }>();
  private readonly txt = new Map<string, Timed & { txt: Record<string, string> }>();
  /** lower-case host → address → timing */
  private readonly hosts = new Map<string, Map<string, Timed>>();
  private readonly queryName: string;

  constructor(
    queryName: string = QUERY_NAME,
    private readonly now: () => number = Date.now,
  ) {
    this.queryName = lower(queryName);
  }

  handle(packet: Pick<Packet, "answers" | "additionals">): ProcessResult {
    const now = this.now();
    this.prune(now);
    const records: Answer[] = [...(packet.answers ?? []), ...(packet.additionals ?? [])];
    const result: ProcessResult = { observations: [], goodbyes: [], followUps: [] };
    const touchedServices = new Set<string>();
    const touchedHosts = new Set<string>();
    const timing = (ttl: number | undefined): Timed => ({ expires: now + (ttl ?? 120) * 1000, received: now });

    // 1. PTR records name the services.
    for (const r of records) {
      if (r.type !== "PTR" || lower(r.name) !== this.queryName) continue;
      const fqdn = String(r.data);
      const label = serviceLabel(fqdn);
      if (!label) continue;
      const key = lower(fqdn);
      if (r.ttl === 0) {
        this.services.delete(key);
        this.srv.delete(key);
        this.txt.delete(key);
        touchedServices.delete(key);
        result.goodbyes.push(label);
      } else {
        this.services.set(key, { label, ...timing(r.ttl) });
        touchedServices.add(key);
      }
    }

    // 2. SRV and TXT of known services.
    for (const r of records) {
      if (r.type !== "SRV" && r.type !== "TXT") continue;
      const key = lower(r.name);
      if (!this.services.has(key)) continue;
      touchedServices.add(key);
      if (r.type === "SRV") {
        if (r.ttl === 0) this.srv.delete(key);
        else this.srv.set(key, { target: normalizeHost(r.data.target), port: r.data.port, ...timing(r.ttl) });
      } else if (r.ttl === 0) {
        this.txt.delete(key);
      } else {
        this.txt.set(key, { txt: decodeTxt(r.data), ...timing(r.ttl) });
      }
    }

    // 3. Addresses of the hosts of known services.
    const targets = new Set([...this.srv.values()].map((s) => lower(s.target)));
    const flushed = new Set<string>();
    for (const r of records) {
      if (r.type !== "A" && r.type !== "AAAA") continue;
      const host = lower(r.name);
      if (!targets.has(host)) continue;
      const address = normalizeAddress(String(r.data));
      if (!address) continue;
      touchedHosts.add(host);
      let addresses = this.hosts.get(host);
      if (!addresses) this.hosts.set(host, (addresses = new Map()));
      // Cache-flush bit (RFC 6762 §10.2): older records of this name and type are outdated.
      const flushKey = `${host} ${r.type}`;
      if (r.flush && !flushed.has(flushKey)) {
        flushed.add(flushKey);
        const ipv4 = r.type === "A";
        for (const [a, t] of addresses) {
          if (a.includes(":") !== ipv4 && t.received < now - 1000) addresses.delete(a);
        }
      }
      if (r.ttl === 0) addresses.delete(address);
      else addresses.set(address, timing(r.ttl));
    }

    // 4. Observations for every service the packet said something about.
    for (const [key, service] of this.services) {
      const srv = this.srv.get(key);
      const host = srv && lower(srv.target);
      if (!touchedServices.has(key) && !(host && touchedHosts.has(host))) continue;
      const addresses = host ? [...(this.hosts.get(host)?.keys() ?? [])] : [];
      result.observations.push({
        name: service.label,
        host: srv?.target,
        port: srv?.port,
        addresses,
        txt: this.txt.get(key)?.txt,
      });
      if (!srv) {
        const labels = [service.label, ...SERVICE_TYPE.split(".")];
        result.followUps.push({ labels, type: "SRV" }, { labels, type: "TXT" });
      } else if (addresses.length === 0) {
        const labels = srv.target.split(".");
        result.followUps.push({ labels, type: "A" }, { labels, type: "AAAA" });
      }
    }
    return result;
  }

  private prune(now: number): void {
    for (const map of [this.services, this.srv, this.txt]) {
      for (const [key, value] of map) if (value.expires <= now) map.delete(key);
    }
    for (const [host, addresses] of this.hosts) {
      for (const [a, t] of addresses) if (t.expires <= now) addresses.delete(a);
      if (addresses.size === 0) this.hosts.delete(host);
    }
  }
}

// ---------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------

export interface NetworkInterfaceInfo {
  name: string;
  address: string;
}

/** The first IPv4 address of every non-loopback interface. */
export function listIPv4Interfaces(): NetworkInterfaceInfo[] {
  const result: NetworkInterfaceInfo[] = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    const entry = entries?.find((e) => e.family === "IPv4" && !e.internal);
    if (entry) result.push({ name, address: entry.address });
  }
  return result;
}

export interface TransportEvents {
  response: [packet: Packet, rinfo: RemoteInfo];
  /** The socket broke after it was opened. */
  failure: [error: Error];
}

/** One multicast socket joined to the mDNS group on one interface (§4.1). */
export interface Transport extends EventEmitter<TransportEvents> {
  open(): Promise<void>;
  send(message: Buffer): void;
  close(): Promise<void>;
}

/** A Transport built on multicast-dns. */
export class MulticastTransport extends EventEmitter<TransportEvents> implements Transport {
  private mdns: makeMdns.MulticastDNS | undefined;
  private socket = createSocket({ type: "udp4", reuseAddr: true });
  private opened = false;

  constructor(
    private readonly iface: NetworkInterfaceInfo,
    private readonly logger: Logger,
  ) {
    super();
  }

  open(): Promise<void> {
    const { address, name } = this.iface;
    return new Promise((resolve, reject) => {
      // Bind to the wildcard address: a socket bound to the interface address
      // does not receive multicast on Linux. multicast=false: memberships are
      // handled here, so that a failure is reported instead of retried silently.
      const mdns = makeMdns({ socket: this.socket, bind: "0.0.0.0", port: MDNS_PORT, multicast: false });
      this.mdns = mdns;
      mdns.on("ready", () => {
        try {
          this.socket.addMembership(MDNS_GROUP, address);
          this.socket.setMulticastInterface(address);
          this.socket.setMulticastTTL(255);
          this.socket.setMulticastLoopback(true);
        } catch (e) {
          reject(new Error(`Cannot join the mDNS multicast group on ${address} (${name}): ${(e as Error).message}`));
          return;
        }
        this.opened = true;
        resolve();
      });
      mdns.on("error", (e: Error) => {
        if (this.opened) this.emit("failure", e);
        else reject(new Error(`Cannot bind UDP port ${MDNS_PORT} for ${address} (${name}): ${e.message}`));
      });
      mdns.on("warning", (e: Error) => this.logger.debug(`mDNS ${name}: ${e.message}`));
      mdns.on("packet", (packet: Packet, rinfo: RemoteInfo) => {
        if (this.logger.enabled("debug")) this.logger.debug(summarize(name, packet, rinfo));
      });
      mdns.on("response", (packet: Packet, rinfo: RemoteInfo) => this.emit("response", packet, rinfo));
    });
  }

  send(message: Buffer): void {
    if (!this.opened) return;
    this.socket.send(message, MDNS_PORT, MDNS_GROUP, (e) => {
      if (e) this.logger.debug(`mDNS ${this.iface.name}: cannot send a query: ${e.message}`);
    });
  }

  close(): Promise<void> {
    this.opened = false;
    return new Promise((resolve) => {
      if (!this.mdns) return resolve();
      try {
        this.mdns.destroy(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

function summarize(iface: string, packet: Packet, rinfo: RemoteInfo): string {
  const records = [...(packet.questions ?? []), ...(packet.answers ?? []), ...(packet.additionals ?? [])];
  const shown = records
    .slice(0, 8)
    .map((r) => {
      const ttl = "ttl" in r && r.ttl === 0 ? " (goodbye)" : "";
      return `${r.type} ${r.name}${ttl}`;
    })
    .join(", ");
  const more = records.length > 8 ? `, … (${records.length - 8} more)` : "";
  return `mDNS ${iface}: ${packet.type} from ${rinfo.address}:${rinfo.port}: ${shown}${more}`;
}

// ---------------------------------------------------------------------------
// The source
// ---------------------------------------------------------------------------

export interface MdnsSourceOptions {
  /** Restrict to the interface with this IPv4 address (§9, `--interface`). */
  interface?: string;
  /** Interval of the continuous queries (§4.2). */
  refreshMs?: number;
  /** Query on start and every refreshMs (serve); off for the one-off scan command. */
  continuous?: boolean;
  /** How often interfaces are checked and failed sockets retried. */
  rescanMs?: number;
  queryName?: string;
  logger?: Logger;
  listInterfaces?: () => NetworkInterfaceInfo[];
  createTransport?: (iface: NetworkInterfaceInfo, logger: Logger) => Transport;
  now?: () => number;
}

interface Slot {
  iface: NetworkInterfaceInfo;
  transport?: Transport;
  error?: string;
}

/** Browses Agama instances over mDNS (§4). */
export class MdnsSource extends DiscoverySource {
  readonly kind = "mdns";
  readonly queryName: string;
  private readonly options: Required<Omit<MdnsSourceOptions, "interface">> & { interface?: string };
  private readonly logger: Logger;
  private readonly processor: MdnsProcessor;
  private readonly slots = new Map<string, Slot>();
  private readonly followUpSent = new Map<string, number>();
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private syncing: Promise<void> | undefined;

  constructor(options: MdnsSourceOptions = {}) {
    super();
    this.logger = options.logger ?? silentLogger;
    this.options = {
      refreshMs: 60_000,
      continuous: true,
      rescanMs: 30_000,
      queryName: QUERY_NAME,
      logger: this.logger,
      listInterfaces: listIPv4Interfaces,
      createTransport: (iface, logger) => new MulticastTransport(iface, logger),
      now: Date.now,
      ...options,
    };
    this.queryName = this.options.queryName;
    this.processor = new MdnsProcessor(this.queryName, this.options.now);
  }

  /** Human description of where the source browses, for the startup output. */
  get scope(): string {
    return this.options.interface ? `on interface ${this.options.interface}` : "on all interfaces";
  }

  async start(): Promise<void> {
    this.running = true;
    await this.sync(false);
    this.timers.push(setInterval(() => void this.sync(true), this.options.rescanMs));
    if (this.options.continuous) {
      this.query();
      this.timers.push(
        setTimeout(() => this.query(), 1000),
        setTimeout(() => this.query(), 3000),
      );
      this.timers.push(setInterval(() => this.query(), this.options.refreshMs));
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    await this.syncing;
    await Promise.all([...this.slots.values()].map((s) => s.transport?.close()));
    this.slots.clear();
  }

  query(): void {
    this.send(encodeQuery([{ labels: this.queryName.split("."), type: "PTR" }]));
  }

  private send(message: Buffer): void {
    for (const slot of this.slots.values()) slot.transport?.send(message);
  }

  /** Opens sockets for new interfaces, closes removed ones and retries failed ones. */
  private sync(queryNew: boolean): Promise<void> {
    if (!this.syncing) {
      this.syncing = this.doSync(queryNew).finally(() => (this.syncing = undefined));
    }
    return this.syncing;
  }

  private async doSync(queryNew: boolean): Promise<void> {
    let wanted = this.options.listInterfaces();
    if (this.options.interface) wanted = wanted.filter((i) => i.address === this.options.interface);
    const keys = new Set(wanted.map((i) => `${i.name} ${i.address}`));

    for (const [key, slot] of this.slots) {
      if (keys.has(key)) continue;
      this.logger.info(`mDNS: interface ${slot.iface.name} (${slot.iface.address}) is gone`);
      this.slots.delete(key);
      await slot.transport?.close();
    }

    const opening: Promise<void>[] = [];
    for (const iface of wanted) {
      const key = `${iface.name} ${iface.address}`;
      const slot = this.slots.get(key) ?? { iface };
      this.slots.set(key, slot);
      if (slot.transport) continue;
      opening.push(this.openSlot(slot, queryNew));
    }
    await Promise.all(opening);
    this.updateState(wanted.length);
  }

  private async openSlot(slot: Slot, queryNew: boolean): Promise<void> {
    const transport = this.options.createTransport(slot.iface, this.logger);
    try {
      await transport.open();
    } catch (e) {
      await transport.close();
      const message = (e as Error).message;
      if (slot.error !== message) this.logger.warn(`${message} (retrying every ${this.options.rescanMs / 1000} s)`);
      slot.error = message;
      return;
    }
    if (!this.running) {
      await transport.close();
      return;
    }
    const recovered = slot.error !== undefined;
    slot.error = undefined;
    slot.transport = transport;
    transport.on("response", (packet) => this.onResponse(packet));
    transport.on("failure", (e) => {
      this.logger.warn(`mDNS socket on ${slot.iface.name} (${slot.iface.address}) failed: ${e.message}`);
      slot.transport = undefined;
      slot.error = e.message;
      void transport.close();
      this.updateState(this.slots.size);
    });
    this.logger[recovered || queryNew ? "info" : "debug"](
      `mDNS: listening on ${slot.iface.name} (${slot.iface.address})`,
    );
    if (queryNew && this.options.continuous)
      transport.send(encodeQuery([{ labels: this.queryName.split("."), type: "PTR" }]));
  }

  private updateState(wantedCount: number): void {
    if (!this.running) return;
    const slots = [...this.slots.values()];
    if (slots.some((s) => s.transport)) {
      this.setState({ ready: true });
    } else if (wantedCount === 0) {
      this.setState({
        ready: false,
        problem: this.options.interface
          ? `No network interface with the IPv4 address ${this.options.interface} found.`
          : "No network interface with an IPv4 address found (besides loopback).",
      });
    } else {
      this.setState({
        ready: false,
        problem: slots
          .map((s) => s.error ?? "")
          .filter(Boolean)
          .join("; "),
      });
    }
  }

  private onResponse(packet: Packet): void {
    const result = this.processor.handle(packet);
    for (const name of result.goodbyes) this.emit("goodbye", name);
    for (const observation of result.observations) this.emit("observation", observation);
    const now = this.options.now();
    const due = result.followUps.filter((q) => {
      const key = questionKey(q);
      const last = this.followUpSent.get(key);
      if (last !== undefined && now - last < 1000) return false;
      this.followUpSent.set(key, now);
      return true;
    });
    if (this.followUpSent.size > 1000) {
      for (const [key, time] of this.followUpSent) if (now - time >= 1000) this.followUpSent.delete(key);
    }
    if (due.length > 0) {
      this.logger.debug(`mDNS: follow-up queries: ${due.map(questionKey).join(", ")}`);
      this.send(encodeQuery(due));
    }
  }
}
