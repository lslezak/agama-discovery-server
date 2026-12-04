import { beforeEach, describe, expect, it } from "vitest";
import type { Instance } from "../../src/model.js";
import { Registry, type LostReason } from "../../src/registry.js";

const NAME = "Agama Installer (https://agama-2.local)";
const ID = "agama installer (https://agama-2.local)._https._tcp.local";

function observation(overrides: Record<string, unknown> = {}) {
  return { name: NAME, host: "agama-2.local", port: 433, addresses: ["192.168.1.120"], ...overrides };
}

describe("Registry", () => {
  let now: number;
  let registry: Registry;
  let events: [string, Instance | string, LostReason?][];

  const create = (options: Partial<ConstructorParameters<typeof Registry>[0]> = {}) => {
    registry = new Registry({ staleAfterMs: 150_000, expireAfterMs: 600_000, now: () => now, ...options });
    events = [];
    registry.on("found", (i) => events.push(["found", i]));
    registry.on("updated", (i) => events.push(["updated", i]));
    registry.on("lost", (i, reason) => events.push(["lost", i.id, reason]));
  };

  beforeEach(() => {
    now = Date.parse("2026-12-04T10:00:00Z");
    create();
  });

  it("creates an instance from the first complete observation", () => {
    registry.observe(observation());
    expect(events).toHaveLength(1);
    const [type, instance] = events[0]!;
    expect(type).toBe("found");
    expect(instance).toEqual({
      id: ID,
      name: NAME,
      host: "agama-2.local",
      hostname: "agama-2",
      port: 433,
      url: "https://agama-2.local",
      addresses: [{ address: "192.168.1.120", family: "IPv4", scope: "private" }],
      txt: {},
      state: "active",
      firstSeen: "2026-12-04T10:00:00.000Z",
      lastSeen: "2026-12-04T10:00:00.000Z",
    });
  });

  it("ignores incomplete observations of unknown instances", () => {
    registry.observe(observation({ host: undefined }));
    registry.observe(observation({ addresses: [] }));
    registry.observe(observation({ addresses: ["not an address"] }));
    expect(events).toEqual([]);
    expect(registry.size).toBe(0);
  });

  it("refreshes lastSeen without an event", () => {
    registry.observe(observation());
    now += 30_000;
    registry.observe(observation());
    expect(events).toHaveLength(1);
    expect(registry.get(ID)?.lastSeen).toBe("2026-12-04T10:00:30.000Z");
  });

  it("refreshes from a partial observation of a known instance", () => {
    registry.observe(observation());
    now += 30_000;
    registry.observe({ name: NAME, addresses: [] });
    expect(registry.get(ID)?.lastSeen).toBe("2026-12-04T10:00:30.000Z");
    expect(registry.get(ID)?.host).toBe("agama-2.local");
  });

  it("merges addresses and reports the change", () => {
    registry.observe(observation());
    registry.observe(observation({ addresses: ["fe80::1", "192.168.1.120"] }));
    expect(events.map((e) => e[0])).toEqual(["found", "updated"]);
    expect(registry.get(ID)?.addresses.map((a) => a.address)).toEqual(["192.168.1.120", "fe80::1"]);
  });

  it("reports changed port, host and TXT", () => {
    registry.observe(observation());
    registry.observe(observation({ port: 443 }));
    registry.observe(observation({ port: 443, host: "other.local" }));
    registry.observe(observation({ port: 443, host: "other.local", txt: { a: "1" } }));
    registry.observe(observation({ port: 443, host: "other.local", txt: { a: "1" } }));
    expect(events.map((e) => e[0])).toEqual(["found", "updated", "updated", "updated"]);
    expect(registry.get(ID)).toMatchObject({ port: 443, url: "https://other.local", txt: { a: "1" } });
  });

  it("treats the name case-insensitively", () => {
    registry.observe(observation());
    registry.observe(observation({ name: NAME.toUpperCase() }));
    expect(registry.size).toBe(1);
  });

  it("drops an address not reported for stale-after while others were", () => {
    registry.observe(observation({ addresses: ["192.168.1.120", "2001:db8::1"] }));
    now += 100_000;
    registry.observe(observation({ addresses: ["192.168.1.120"] }));
    expect(registry.get(ID)?.addresses).toHaveLength(2);
    now += 60_000;
    registry.observe(observation({ addresses: ["192.168.1.120"] }));
    expect(registry.get(ID)?.addresses.map((a) => a.address)).toEqual(["192.168.1.120"]);
    expect(events.map((e) => e[0])).toEqual(["found", "updated"]);
  });

  it("keeps the addresses of an instance that went silent", () => {
    registry.observe(observation());
    now += 300_000;
    registry.tick();
    registry.observe({ name: NAME, addresses: [] });
    expect(registry.get(ID)?.addresses).toHaveLength(1);
  });

  it("replaces addresses for complete observations", () => {
    registry.observe(observation({ addresses: ["10.0.0.1", "10.0.0.2"], complete: true }));
    registry.observe(observation({ addresses: ["10.0.0.2", "10.0.0.3"], complete: true }));
    expect(registry.get(ID)?.addresses.map((a) => a.address)).toEqual(["10.0.0.2", "10.0.0.3"]);
  });

  it("becomes stale after stale-after and active again when seen", () => {
    registry.observe(observation());
    now += 149_000;
    registry.tick();
    expect(registry.get(ID)?.state).toBe("active");
    now += 1000;
    registry.tick();
    expect(registry.get(ID)?.state).toBe("stale");
    registry.tick();
    registry.observe(observation());
    expect(registry.get(ID)?.state).toBe("active");
    expect(events.map((e) => [e[0], (e[1] as Instance).state])).toEqual([
      ["found", "active"],
      ["updated", "stale"],
      ["updated", "active"],
    ]);
  });

  it("expires after expire-after", () => {
    registry.observe(observation());
    now += 600_000;
    registry.tick();
    expect(registry.size).toBe(0);
    expect(events.at(-1)).toEqual(["lost", ID, "expired"]);
  });

  it("removes an instance on goodbye", () => {
    registry.observe(observation());
    registry.goodbye(NAME.toLowerCase());
    registry.goodbye("Unknown");
    expect(events.at(-1)).toEqual(["lost", ID, "goodbye"]);
    expect(events).toHaveLength(2);
  });

  it("marks the non-responders of a scan stale", () => {
    registry.observe(observation());
    registry.observe(observation({ name: "Agama Installer (https://agama.local)", host: "agama.local" }));
    now += 10_000;
    const scanStart = now;
    now += 500;
    registry.observe(observation());
    now += 2500;
    registry.markStaleSince(scanStart);
    expect(registry.list().map((i) => [i.hostname, i.state])).toEqual([
      ["agama", "stale"],
      ["agama-2", "active"],
    ]);
  });

  it("applies no timers when disabled (fake source)", () => {
    create({ timers: false });
    registry.observe(observation());
    now += 3_600_000;
    registry.tick();
    registry.markStaleSince(now);
    expect(registry.get(ID)?.state).toBe("active");
  });

  it("sorts by hostname, then id", () => {
    for (const host of ["b.local", "a.local", "B2.local"]) {
      registry.observe(observation({ name: `Agama Installer (https://${host})`, host }));
    }
    registry.observe(observation({ name: "Another", host: "a.local" }));
    expect(registry.list().map((i) => i.id)).toEqual([
      "agama installer (https://a.local)._https._tcp.local",
      "another._https._tcp.local",
      "agama installer (https://b.local)._https._tcp.local",
      "agama installer (https://b2.local)._https._tcp.local",
    ]);
  });

  it("holds at most the instance limit", () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m) } as unknown as import("../../src/log.js").Logger;
    create({ maxInstances: 2, logger });
    for (const n of [1, 2, 3, 4]) registry.observe(observation({ name: `n${n}` }));
    expect(registry.size).toBe(2);
    expect(warnings).toHaveLength(1);
  });
});
