import { EventEmitter } from "node:events";
import dnsPacket from "dns-packet";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MdnsProcessor,
  MdnsSource,
  type NetworkInterfaceInfo,
  type Transport,
  type TransportEvents,
  encodeQuery,
  serviceLabel,
} from "../../src/discovery/mdns.js";
import type { Observation } from "../../src/model.js";
import { QUERY, a, aaaa, goodbye, ptr, serviceName, srv, subtypeAnswer, txt, wire } from "../fixtures/packets.js";

describe("encodeQuery", () => {
  it("encodes the subtype PTR query (§4.1)", () => {
    const packet = dnsPacket.decode(encodeQuery([{ labels: QUERY.split("."), type: "PTR" }]));
    expect(packet.id).toBe(0);
    expect(packet.type).toBe("query");
    expect(packet.questions).toEqual([{ name: "_agama._sub._https._tcp.local", type: "PTR", class: "IN" }]);
  });

  it("keeps a dot inside the service instance label", () => {
    const label = "Agama Installer (https://agama-2.local)";
    const buffer = encodeQuery([{ labels: [label, "_https", "_tcp", "local"], type: "SRV" }]);
    // One label of 39 bytes, not split at the dot.
    expect(buffer[12]).toBe(Buffer.byteLength(label));
    expect(dnsPacket.decode(buffer).questions?.[0]).toMatchObject({ name: serviceName("agama-2.local"), type: "SRV" });
  });

  it("rejects invalid labels", () => {
    expect(() => encodeQuery([{ labels: ["", "local"], type: "A" }])).toThrow();
    expect(() => encodeQuery([{ labels: ["x".repeat(64)], type: "A" }])).toThrow();
  });
});

describe("serviceLabel", () => {
  it("strips the service type", () => {
    expect(serviceLabel("Agama Installer (https://agama.local)._https._tcp.local.")).toBe(
      "Agama Installer (https://agama.local)",
    );
    expect(serviceLabel("Printer._ipp._tcp.local")).toBeUndefined();
    expect(serviceLabel("_https._tcp.local")).toBeUndefined();
  });
});

describe("MdnsProcessor", () => {
  let now: number;
  let processor: MdnsProcessor;

  beforeEach(() => {
    now = 1_000_000;
    processor = new MdnsProcessor(QUERY, () => now);
  });

  it("turns a subtype answer with additional records into an observation", () => {
    const result = processor.handle(
      subtypeAnswer({ host: "agama-2.local", ipv4: ["192.168.1.120"], ipv6: ["fe80::5054:ff:fe12:3456"] }),
    );
    expect(result).toEqual({
      observations: [
        {
          name: "Agama Installer (https://agama-2.local)",
          host: "agama-2.local",
          port: 433,
          addresses: ["192.168.1.120", "fe80::5054:ff:fe12:3456"],
          txt: {},
        },
      ],
      goodbyes: [],
      followUps: [],
    });
  });

  it("asks for SRV and TXT when the answer has only the PTR", () => {
    const result = processor.handle(wire({ answers: [ptr("agama.local")] }));
    expect(result.observations).toEqual([
      {
        name: "Agama Installer (https://agama.local)",
        host: undefined,
        port: undefined,
        addresses: [],
        txt: undefined,
      },
    ]);
    const labels = ["Agama Installer (https://agama.local)", "_https", "_tcp", "local"];
    expect(result.followUps).toEqual([
      { labels, type: "SRV" },
      { labels, type: "TXT" },
    ]);
  });

  it("asks for addresses when the answer lacks them, and completes with the follow-up answers", () => {
    processor.handle(wire({ answers: [ptr("agama.local")] }));
    const second = processor.handle(wire({ answers: [srv("agama.local"), txt("agama.local", ["k=v", "flag"])] }));
    expect(second.observations[0]).toMatchObject({ host: "agama.local", port: 433, addresses: [] });
    expect(second.followUps).toEqual([
      { labels: ["agama", "local"], type: "A" },
      { labels: ["agama", "local"], type: "AAAA" },
    ]);
    const third = processor.handle(wire({ answers: [a("agama.local", "10.0.0.5")] }));
    expect(third.observations).toEqual([
      {
        name: "Agama Installer (https://agama.local)",
        host: "agama.local",
        port: 433,
        addresses: ["10.0.0.5"],
        txt: { k: "v", flag: "" },
      },
    ]);
    expect(third.followUps).toEqual([]);
  });

  it("ignores other services and unrelated hosts", () => {
    const result = processor.handle(
      wire({
        answers: [
          { name: "_https._tcp.local", type: "PTR", ttl: 4500, data: "NAS._https._tcp.local" },
          { name: "NAS._https._tcp.local", type: "SRV", ttl: 120, data: { port: 443, target: "nas.local" } },
          a("nas.local", "10.0.0.9"),
        ],
      }),
    );
    expect(result).toEqual({ observations: [], goodbyes: [], followUps: [] });
  });

  it("processes unsolicited announcements (all records as answers)", () => {
    const result = processor.handle(
      wire({ answers: [a("agama.local", "10.0.0.5"), srv("agama.local"), txt("agama.local"), ptr("agama.local")] }),
    );
    expect(result.observations).toMatchObject([{ host: "agama.local", addresses: ["10.0.0.5"] }]);
  });

  it("reports goodbyes and forgets the service", () => {
    processor.handle(subtypeAnswer({ host: "agama.local", ipv4: ["10.0.0.5"] }));
    const result = processor.handle(goodbye("agama.local"));
    expect(result.goodbyes).toEqual(["Agama Installer (https://agama.local)"]);
    expect(result.observations).toEqual([]);
    // An address update for the host no longer produces an observation.
    expect(processor.handle(wire({ answers: [a("agama.local", "10.0.0.6")] })).observations).toEqual([]);
  });

  it("handles a renamed host as one lost and one found", () => {
    processor.handle(subtypeAnswer({ host: "agama.local", ipv4: ["10.0.0.5"] }));
    const bye = processor.handle(goodbye("agama.local"));
    const hello = processor.handle(subtypeAnswer({ host: "installer.local", ipv4: ["10.0.0.5"] }));
    expect(bye.goodbyes).toEqual(["Agama Installer (https://agama.local)"]);
    expect(hello.observations).toMatchObject([
      { name: "Agama Installer (https://installer.local)", host: "installer.local" },
    ]);
  });

  it("re-reports cached addresses on a later PTR-only answer until their TTL ends", () => {
    processor.handle(subtypeAnswer({ host: "agama.local", ipv4: ["10.0.0.5"] }));
    now += 60_000;
    expect(processor.handle(wire({ answers: [ptr("agama.local")] })).observations[0]?.addresses).toEqual(["10.0.0.5"]);
    now += 61_000;
    const late = processor.handle(wire({ answers: [ptr("agama.local")] }));
    // SRV and addresses expired (TTL 120 s): ask again.
    expect(late.observations[0]).toMatchObject({ host: undefined, addresses: [] });
    expect(late.followUps.map((q) => q.type)).toEqual(["SRV", "TXT"]);
  });

  it("flushes older addresses on cache-flush records and drops goodbye addresses", () => {
    processor.handle(subtypeAnswer({ host: "agama.local", ipv4: ["10.0.0.5"], ipv6: ["fd00::5"] }));
    now += 5000;
    const changed = processor.handle(wire({ answers: [a("agama.local", "10.0.0.7")] }));
    expect(changed.observations[0]?.addresses).toEqual(["fd00::5", "10.0.0.7"]);
    const bye = processor.handle(wire({ answers: [aaaa("agama.local", "fd00::5", 0, false)] }));
    expect(bye.observations[0]?.addresses).toEqual(["10.0.0.7"]);
  });
});

class FakeTransport extends EventEmitter<TransportEvents> implements Transport {
  sent: Buffer[] = [];
  closed = false;
  constructor(
    readonly iface: NetworkInterfaceInfo,
    private readonly fail?: string,
  ) {
    super();
  }
  async open() {
    if (this.fail) throw new Error(this.fail);
  }
  send(message: Buffer) {
    this.sent.push(message);
  }
  async close() {
    this.closed = true;
  }
  questions() {
    return this.sent.map((b) =>
      dnsPacket
        .decode(b)
        .questions?.map((q) => `${q.type} ${q.name}`)
        .join(", "),
    );
  }
}

describe("MdnsSource", () => {
  let interfaces: NetworkInterfaceInfo[];
  let transports: FakeTransport[];
  let failing: Set<string>;
  let source: MdnsSource;

  const create = (options: ConstructorParameters<typeof MdnsSource>[0] = {}) => {
    source = new MdnsSource({
      listInterfaces: () => interfaces,
      createTransport: (iface) => {
        const t = new FakeTransport(iface, failing.has(iface.address) ? `cannot join on ${iface.address}` : undefined);
        transports.push(t);
        return t;
      },
      ...options,
    });
    return source;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    interfaces = [
      { name: "eth0", address: "192.168.1.10" },
      { name: "virbr0", address: "192.168.122.1" },
    ];
    transports = [];
    failing = new Set();
  });

  afterEach(async () => {
    await source?.stop();
    vi.useRealTimers();
  });

  it("opens one socket per interface and queries at 0, 1 and 3 s, then every refresh", async () => {
    await create({ refreshMs: 60_000 }).start();
    expect(transports.map((t) => t.iface.name)).toEqual(["eth0", "virbr0"]);
    expect(source.state).toEqual({ ready: true });
    const count = () => transports[0]!.sent.length;
    expect(count()).toBe(1);
    expect(transports[0]!.questions()).toEqual([`PTR ${QUERY}`]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(count()).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(count()).toBe(3);
    await vi.advanceTimersByTimeAsync(57_000);
    expect(count()).toBe(4);
    expect(transports[1]!.sent.length).toBe(4);
  });

  it("sends no automatic queries when not continuous", async () => {
    await create({ continuous: false }).start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transports[0]!.sent).toHaveLength(0);
    source.query();
    expect(transports[0]!.sent).toHaveLength(1);
  });

  it("restricts to --interface", async () => {
    await create({ interface: "192.168.122.1" }).start();
    expect(transports.map((t) => t.iface.name)).toEqual(["virbr0"]);
  });

  it("reports a missing interface", async () => {
    await create({ interface: "10.9.9.9" }).start();
    expect(source.state.ready).toBe(false);
    expect(source.state.problem).toMatch(/10\.9\.9\.9/);
  });

  it("is not ready when no socket can be opened, and recovers on the retry", async () => {
    failing = new Set(["192.168.1.10", "192.168.122.1"]);
    const states: unknown[] = [];
    create({ rescanMs: 30_000 }).on("state", (s) => states.push(s));
    await source.start();
    expect(source.state.ready).toBe(false);
    expect(source.state.problem).toMatch(/cannot join on 192\.168\.1\.10; cannot join on 192\.168\.122\.1/);
    failing.clear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(source.state).toEqual({ ready: true });
    expect(states).toHaveLength(2);
  });

  it("follows interfaces that come and go", async () => {
    await create({ rescanMs: 30_000 }).start();
    interfaces = [{ name: "tun0", address: "10.8.0.2" }, interfaces[0]!];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(transports.find((t) => t.iface.name === "virbr0")?.closed).toBe(true);
    const tun = transports.find((t) => t.iface.name === "tun0")!;
    expect(tun.closed).toBe(false);
    // A new interface gets a query right away.
    expect(tun.questions()[0]).toBe(`PTR ${QUERY}`);
  });

  it("emits observations and goodbyes and sends rate-limited follow-up queries", async () => {
    await create({ continuous: false }).start();
    const observations: Observation[] = [];
    const goodbyes: string[] = [];
    source.on("observation", (o) => observations.push(o));
    source.on("goodbye", (n) => goodbyes.push(n));
    const t = transports[0]!;
    const onlyPtr = wire({ answers: [ptr("agama.local")] });
    // The same packet arrives on both sockets (Linux delivers group traffic to all of them).
    t.emit("response", onlyPtr, { address: "192.168.1.50", port: 5353, family: "IPv4", size: 0 });
    transports[1]!.emit("response", onlyPtr, { address: "192.168.1.50", port: 5353, family: "IPv4", size: 0 });
    expect(observations).toHaveLength(2);
    expect(t.questions()).toEqual([`SRV ${serviceName("agama.local")}, TXT ${serviceName("agama.local")}`]);
    await vi.advanceTimersByTimeAsync(1000);
    t.emit("response", subtypeAnswer({ host: "agama.local", ipv4: ["10.0.0.5"] }), {
      address: "192.168.1.50",
      port: 5353,
      family: "IPv4",
      size: 0,
    });
    expect(observations.at(-1)).toMatchObject({ host: "agama.local", addresses: ["10.0.0.5"] });
    t.emit("response", goodbye("agama.local"), { address: "192.168.1.50", port: 5353, family: "IPv4", size: 0 });
    expect(goodbyes).toEqual(["Agama Installer (https://agama.local)"]);
  });

  it("closes its sockets on stop", async () => {
    await create().start();
    await source.stop();
    expect(transports.every((t) => t.closed)).toBe(true);
  });
});
