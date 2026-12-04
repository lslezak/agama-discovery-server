import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiscoverySource } from "../../src/discovery/source.js";
import { Registry } from "../../src/registry.js";
import { Scanner, checkDuration } from "../../src/scanner.js";

class TestSource extends DiscoverySource {
  readonly kind = "mdns";
  queries = 0;
  responders: string[] = [];
  async start() {}
  async stop() {}
  query() {
    this.queries++;
    for (const host of this.responders) {
      this.emit("observation", { name: host, host, addresses: ["10.0.0.1"] });
    }
  }
}

describe("Scanner", () => {
  let source: TestSource;
  let registry: Registry;
  let scanner: Scanner;

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-12-04T10:00:00Z") });
    source = new TestSource();
    registry = new Registry({ staleAfterMs: 150_000, expireAfterMs: 600_000 });
    source.on("observation", (o) => registry.observe(o));
    scanner = new Scanner(source, registry);
  });

  afterEach(() => vi.useRealTimers());

  it("queries at 0 s and 1 s and finishes after the duration", async () => {
    const started = vi.fn();
    scanner.on("started", started);
    const promise = scanner.scan(3000, "me");
    expect(scanner.scanning).toBe(true);
    expect(started).toHaveBeenCalledWith({ durationMs: 3000, requester: "me" });
    expect(source.queries).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(source.queries).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await promise;
    expect(source.queries).toBe(2);
    expect(scanner.scanning).toBe(false);
    expect(result).toMatchObject({
      startedAt: "2026-12-04T10:00:00.000Z",
      finishedAt: "2026-12-04T10:00:03.000Z",
      cached: false,
    });
    expect(scanner.lastScan).toBe("2026-12-04T10:00:03.000Z");
  });

  it("joins a running scan", async () => {
    const first = scanner.scan(3000);
    const second = scanner.scan(10_000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await second).toBe(await first);
    expect(source.queries).toBe(2);
  });

  it("returns the cached result within 5 s of the last scan", async () => {
    const first = scanner.scan(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await first;
    await vi.advanceTimersByTimeAsync(4999);
    const cached = await scanner.scan(1000);
    expect(cached.cached).toBe(true);
    expect(cached.finishedAt).toBe((await first).finishedAt);
    expect(source.queries).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const fresh = scanner.scan(1000);
    expect(source.queries).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await fresh).cached).toBe(false);
  });

  it("marks instances that answered neither query stale and lists the rest active", async () => {
    source.responders = ["a", "b"];
    source.query();
    source.responders = ["a"];
    vi.advanceTimersByTime(10_000);
    const promise = scanner.scan(2000);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await promise;
    expect(result.instances.map((i) => [i.name, i.state])).toEqual([
      ["a", "active"],
      ["b", "stale"],
    ]);
  });

  it("finishes at once when stopped", async () => {
    const promise = scanner.scan(30_000);
    scanner.stop();
    expect((await promise).cached).toBe(false);
  });

  it("validates durations", () => {
    expect(checkDuration(undefined)).toBeUndefined();
    expect(checkDuration(1000)).toBeUndefined();
    expect(checkDuration(30_000)).toBeUndefined();
    expect(checkDuration(999)).toMatch(/between/);
    expect(checkDuration(30_001)).toMatch(/between/);
    expect(checkDuration(1500.5)).toMatch(/integer/);
    expect(checkDuration("3000")).toMatch(/integer/);
  });
});
