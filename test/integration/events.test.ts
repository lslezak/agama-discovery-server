import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { Client, type TestServer, agama, startServer, upgradeStatus } from "./helpers.js";

const DASHBOARD = "https://dashboard.example";

describe("WebSocket events (§6)", () => {
  let t: TestServer;
  const clients: Client[] = [];
  const connect = async (options: Parameters<typeof Client.connect>[1] = { origin: DASHBOARD }) => {
    const c = await Client.connect(t.port, options);
    clients.push(c);
    return c;
  };

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await t?.close();
  });

  it("starts with a hello holding the full state", async () => {
    t = await startServer([agama("agama.local"), agama("agama-2.local")], { allowOrigins: [DASHBOARD] });
    const c = await connect();
    const hello = await c.next();
    expect(hello).toMatchObject({
      type: "hello",
      seq: 0,
      apiVersion: 1,
      source: "fake",
      mdnsReady: true,
      scanning: false,
      lastScan: null,
    });
    expect((hello.instances as { hostname: string }[]).map((i) => i.hostname)).toEqual(["agama", "agama-2"]);
  });

  it("sends found, updated and lost after edits of the fake file, with increasing seq", async () => {
    t = await startServer([agama("agama.local")]);
    const c = await connect();
    await c.next("hello");

    await t.setInstances([agama("agama.local"), agama("agama-2.local")]);
    const found = await c.next();
    expect(found).toMatchObject({
      type: "instanceFound",
      seq: 1,
      instance: { host: "agama-2.local", state: "active" },
    });

    await t.setInstances([agama("agama.local", ["127.0.0.1", "::1"]), agama("agama-2.local")]);
    const updated = await c.next();
    expect(updated).toMatchObject({ type: "instanceUpdated", seq: 2, instance: { host: "agama.local" } });
    expect((updated.instance as { addresses: unknown[] }).addresses).toHaveLength(2);

    await t.setInstances([agama("agama-2.local")]);
    const lost = await c.next();
    expect(lost).toEqual({
      type: "instanceLost",
      seq: 3,
      id: "agama installer (https://agama.local)._https._tcp.local",
      reason: "goodbye",
    });
  });

  it("keeps the last valid content when the fake file becomes invalid", async () => {
    t = await startServer([agama("agama.local")]);
    const c = await connect();
    await c.next("hello");
    await t.setInstances("{ not json");
    await t.setInstances('{"instances": [{"name": "x"}]}');
    await new Promise((r) => setTimeout(r, 200));
    expect(t.server.registry.size).toBe(1);
    await t.setInstances([agama("agama.local"), agama("agama-2.local")]);
    expect(await c.next()).toMatchObject({ type: "instanceFound", seq: 1 });
  });

  it("runs scans requested over the socket and tells everyone", async () => {
    t = await startServer([agama("agama.local")], { allowOrigins: [DASHBOARD] });
    const a = await connect();
    const b = await connect();
    await a.next("hello");
    await b.next("hello");
    a.send({ type: "scan", durationMs: 1000 });
    expect(await a.next()).toEqual({ type: "scanStarted", seq: 1, durationMs: 1000, requestedBy: "this" });
    expect(await b.next()).toEqual({ type: "scanStarted", seq: 1, durationMs: 1000, requestedBy: "other" });
    const finished = await a.next();
    expect(finished).toMatchObject({ type: "scanFinished", seq: 2, count: 1, cached: false });
    expect(await b.next()).toMatchObject({ type: "scanFinished", seq: 2, count: 1 });

    // Within the rate limit: only the requester gets the cached result.
    b.send({ type: "scan" });
    expect(await b.next()).toMatchObject({
      type: "scanFinished",
      seq: 3,
      cached: true,
      finishedAt: finished.finishedAt,
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(a.messages).toHaveLength(3);
  });

  it("reports invalid messages and stays open", async () => {
    t = await startServer([agama("agama.local")]);
    const c = await connect();
    await c.next("hello");
    c.send("not json");
    expect(await c.next()).toMatchObject({ type: "error", seq: 1, detail: expect.stringMatching(/JSON/) });
    c.send({ type: "dance" });
    expect(await c.next()).toMatchObject({ type: "error", seq: 2, detail: expect.stringMatching(/dance/) });
    c.send([1, 2]);
    expect(await c.next()).toMatchObject({ type: "error", seq: 3 });
    c.send({ type: "scan", durationMs: 5 });
    expect(await c.next()).toMatchObject({ type: "error", seq: 4, detail: expect.stringMatching(/between/) });
    c.ws.send(Buffer.from("{}"), { binary: true });
    expect(await c.next()).toMatchObject({ type: "error", seq: 5, detail: expect.stringMatching(/Binary/) });
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes the connection with 1009 for messages over 4 KiB", async () => {
    t = await startServer([agama("agama.local")]);
    const c = await connect();
    await c.next("hello");
    c.send({ type: "scan", padding: "x".repeat(5000) });
    expect(await c.closed()).toBe(1009);
  });

  it("sends keepalives", async () => {
    t = await startServer([agama("agama.local")], { keepaliveMs: 100 });
    const c = await connect();
    await c.next("hello");
    const k1 = await c.next();
    const k2 = await c.next();
    expect(k1).toMatchObject({ type: "keepalive", seq: 1 });
    expect(k2).toMatchObject({ type: "keepalive", seq: 2 });
    expect(Date.parse(k1.time as string)).not.toBeNaN();
  });

  it("refuses foreign origins with 403 and accepts upgrades without Origin", async () => {
    t = await startServer([agama("agama.local")], { allowOrigins: [DASHBOARD] });
    expect(await upgradeStatus(t.port, { Origin: "https://evil.example" })).toBe(403);
    expect(await upgradeStatus(t.port, { Origin: DASHBOARD })).toBe(101);
    expect(await upgradeStatus(t.port, {})).toBe(101);
    const noOrigin = await connect({});
    expect((await noOrigin.next()).type).toBe("hello");
  });

  it("accepts the server's own origin (the status page) with a restricted list", async () => {
    t = await startServer([agama("agama.local")], { allowOrigins: [DASHBOARD] });
    expect(await upgradeStatus(t.port, { Origin: `http://localhost:${t.port}` })).toBe(101);
    expect(await upgradeStatus(t.port, { Origin: `http://127.0.0.1:${t.port}`, Host: `127.0.0.1:${t.port}` })).toBe(
      101,
    );
    expect(await upgradeStatus(t.port, { Origin: `http://localhost:${t.port + 1}` })).toBe(403);
    expect(await upgradeStatus(t.port, { Origin: `https://localhost:${t.port}` })).toBe(403);
  });

  it("accepts any origin with *", async () => {
    t = await startServer([agama("agama.local")]);
    expect(await upgradeStatus(t.port, { Origin: "https://anything.example" })).toBe(101);
  });

  it("refuses a foreign Host with 421 and other paths with 404", async () => {
    t = await startServer([agama("agama.local")]);
    expect(await upgradeStatus(t.port, { Host: `evil.example:${t.port}` })).toBe(421);
    expect(await upgradeStatus(t.port, {}, "/api/v1/other")).toBe(404);
  });

  it("limits the number of connections", async () => {
    t = await startServer([agama("agama.local")], { maxConnections: 2 });
    const a = await connect();
    await connect();
    expect(await upgradeStatus(t.port, {})).toBe(503);
    a.close();
    await new Promise((r) => setTimeout(r, 100));
    const c = await connect();
    expect((await c.next()).type).toBe("hello");
  });

  it("closes connections with 1001 on shutdown", async () => {
    t = await startServer([agama("agama.local")]);
    const c = await connect();
    await c.next("hello");
    const closed = c.closed();
    await t.server.stop();
    expect(await closed).toBe(1001);
  });
});
