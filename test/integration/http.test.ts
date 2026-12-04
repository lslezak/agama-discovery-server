import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type TestServer, agama, request, startServer } from "./helpers.js";

const DASHBOARD = "https://dashboard.example";

describe("REST API (§5)", () => {
  let t: TestServer;

  beforeAll(async () => {
    t = await startServer(
      [agama("b-host.local", ["127.0.0.1"], 9443), agama("a-host.local", ["fe80::1", "10.0.0.1"])],
      {
        scanRateLimitMs: 0,
      },
    );
  });
  afterAll(() => t.close());

  it("GET /api/v1/info", async () => {
    const res = await request(t.port, { path: "/api/v1/info" });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    const info = res.json();
    expect(info).toMatchObject({
      service: "agama-discovery-server",
      apiVersion: 1,
      source: "fake",
      query: "_agama._sub._https._tcp.local",
      refreshSeconds: 60,
      staleAfterSeconds: 150,
      expireAfterSeconds: 600,
      mdnsReady: true,
    });
    expect(info.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(Date.parse(info.startedAt as string)).not.toBeNaN();
    expect(info).not.toHaveProperty("problem");
  });

  it("GET /api/v1/instances, sorted by hostname", async () => {
    const res = await request(t.port, { path: "/api/v1/instances" });
    expect(res.status).toBe(200);
    const body = res.json<{ instances: { hostname: string; url: string; addresses: unknown[] }[] }>();
    expect(body).toMatchObject({ scanning: false, lastScan: null });
    expect(body.instances.map((i) => [i.hostname, i.url])).toEqual([
      ["a-host", "https://a-host.local"],
      ["b-host", "https://b-host.local:9443"],
    ]);
    expect(body.instances[0]!.addresses).toEqual([
      { address: "10.0.0.1", family: "IPv4", scope: "private" },
      { address: "fe80::1", family: "IPv6", scope: "link-local" },
    ]);
  });

  it("HEAD answers like GET without a body", async () => {
    const res = await request(t.port, { method: "HEAD", path: "/api/v1/info" });
    expect(res.status).toBe(200);
    expect(res.body).toBe("");
  });

  it("ignores the query string", async () => {
    expect((await request(t.port, { path: "/api/v1/info?x=1" })).status).toBe(200);
  });

  describe("POST /api/v1/scan", () => {
    it("runs a scan with the default duration for an empty body", async () => {
      const started = Date.now();
      const res = await request(t.port, { method: "POST", path: "/api/v1/scan" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
      expect(res.status).toBe(200);
      const body = res.json<{ startedAt: string; finishedAt: string; cached: boolean; instances: unknown[] }>();
      expect(body.cached).toBe(false);
      expect(body.instances).toHaveLength(2);
      expect(Date.parse(body.finishedAt) - Date.parse(body.startedAt)).toBeGreaterThanOrEqual(2900);
      const list = (await request(t.port, { path: "/api/v1/instances" })).json();
      expect(list.lastScan).toBe(body.finishedAt);
    });

    it("accepts {} and durationMs", async () => {
      expect((await request(t.port, { method: "POST", path: "/api/v1/scan", body: "{}" })).status).toBe(200);
      const res = await request(t.port, {
        method: "POST",
        path: "/api/v1/scan",
        body: JSON.stringify({ durationMs: 1000 }),
        headers: { "Content-Type": "application/json" },
      });
      expect(res.status).toBe(200);
      const body = res.json<{ startedAt: string; finishedAt: string }>();
      expect(Date.parse(body.finishedAt) - Date.parse(body.startedAt)).toBeLessThan(1500);
    });

    it.each([
      ['{"durationMs": 999}', /between/],
      ['{"durationMs": 30001}', /between/],
      ['{"durationMs": "3000"}', /integer/],
      ["[]", /object/],
      ["null", /object/],
      ["{nope", /JSON/],
    ])("refuses %s with 400", async (body, detail) => {
      const res = await request(t.port, { method: "POST", path: "/api/v1/scan", body });
      expect(res.status).toBe(400);
      expect(res.headers["content-type"]).toBe("application/problem+json; charset=utf-8");
      const problem = res.json();
      expect(problem).toMatchObject({ type: "about:blank", title: "Bad Request", status: 400 });
      expect(problem.detail).toMatch(detail);
    });
  });

  it("answers 404 for unknown paths", async () => {
    const res = await request(t.port, { path: "/api/v1/nothing" });
    expect(res.status).toBe(404);
    expect(res.json()).toMatchObject({ type: "about:blank", title: "Not Found", status: 404 });
    expect((await request(t.port, { path: "/api/v1/info/" })).status).toBe(404);
  });

  it("answers 405 for other methods", async () => {
    const res = await request(t.port, { method: "DELETE", path: "/api/v1/instances" });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("GET, HEAD, OPTIONS");
    expect((await request(t.port, { method: "GET", path: "/api/v1/scan" })).status).toBe(405);
    expect((await request(t.port, { method: "POST", path: "/api/v1/info" })).status).toBe(405);
  });

  it("answers 413 for bodies over 4 KiB", async () => {
    const res = await request(t.port, { method: "POST", path: "/api/v1/scan", body: " ".repeat(4097) });
    expect(res.status).toBe(413);
    expect(res.json()).toMatchObject({ status: 413, title: "Payload Too Large" });
  });

  it("answers 426 for the events path without an upgrade", async () => {
    const res = await request(t.port, { path: "/api/v1/events" });
    expect(res.status).toBe(426);
    expect(res.headers.upgrade).toBe("websocket");
  });

  it("refuses a foreign Host with 421 (DNS rebinding)", async () => {
    const res = await request(t.port, { path: "/api/v1/info", headers: { Host: `evil.example:${t.port}` } });
    expect(res.status).toBe(421);
    expect(res.json()).toMatchObject({ status: 421, title: "Misdirected Request" });
    expect((await request(t.port, { path: "/", headers: { Host: `attacker.example:${t.port}` } })).status).toBe(421);
  });

  it("accepts 127.0.0.1 and [::1] as Host", async () => {
    expect((await request(t.port, { path: "/api/v1/info", headers: { Host: `127.0.0.1:${t.port}` } })).status).toBe(
      200,
    );
    expect((await request(t.port, { path: "/api/v1/info", headers: { Host: `[::1]:${t.port}` } })).status).toBe(200);
  });

  it("serves the status page", async () => {
    const res = await request(t.port, { path: "/" });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.body).toContain('<noscript><meta http-equiv="refresh" content="10"></noscript>');
    expect(res.body).toContain("a-host");
    expect(res.body).toContain("https://b-host.local:9443");
    // Addresses link to the instance by IP; IPv6 link-local ones cannot be opened by browsers.
    expect(res.body).toContain('<a href="https://127.0.0.1:9443" target="_blank" rel="noreferrer">127.0.0.1 ');
    expect(res.body).toContain('<a href="https://10.0.0.1" target="_blank" rel="noreferrer">10.0.0.1 ');
    expect(res.body).toContain('<a href="https://b-host.local:9443" target="_blank" rel="noreferrer">');
    expect(res.body).not.toContain('href="https://[fe80::1]');
    expect(res.body).toContain("fe80::1 <small>(link-local)</small>");
    expect(res.body).not.toMatch(/<link|src=/i);
    // One inline script, allowed by its hash and nothing else.
    const scripts = [...res.body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(scripts).toHaveLength(1);
    const hash = createHash("sha256").update(scripts[0]!).digest("base64");
    expect(res.headers["content-security-policy"]).toContain(`script-src 'sha256-${hash}';`);
    expect(res.headers["content-security-policy"]).toContain("connect-src 'self'");
    expect(res.headers["content-security-policy"]).not.toContain("unsafe-eval");
  });

  it("allows only the official dashboard by default", async () => {
    const d = await startServer([agama("agama.local")], { allowOrigins: undefined });
    try {
      const official = await request(d.port, {
        path: "/api/v1/info",
        headers: { Origin: "https://lslezak.github.io" },
      });
      expect(official.headers["access-control-allow-origin"]).toBe("https://lslezak.github.io");
      const other = await request(d.port, { path: "/api/v1/info", headers: { Origin: DASHBOARD } });
      expect(other.headers["access-control-allow-origin"]).toBeUndefined();
    } finally {
      await d.close();
    }
  });

  it("sends CORS headers with * on success and errors", async () => {
    for (const [method, path] of [
      ["GET", "/api/v1/info"],
      ["GET", "/missing"],
      ["PUT", "/api/v1/info"],
    ] as const) {
      const res = await request(t.port, { method, path, headers: { Origin: DASHBOARD } });
      expect(res.headers["access-control-allow-origin"], `${method} ${path}`).toBe("*");
    }
  });
});

describe("origin allow-list (§8.3)", () => {
  let t: TestServer;

  beforeAll(async () => {
    t = await startServer([agama("agama.local")], { allowOrigins: [DASHBOARD] });
  });
  afterAll(() => t.close());

  it.each([
    ["GET", "/api/v1/info", undefined, 200],
    ["GET", "/api/v1/nothing", undefined, 404],
    ["POST", "/api/v1/scan", '{"durationMs": 5}', 400],
    ["POST", "/api/v1/scan", "x".repeat(5000), 413],
    ["DELETE", "/api/v1/info", undefined, 405],
  ])("%s %s: CORS headers for the allowed origin (status %d)", async (method, path, body, status) => {
    const res = await request(t.port, { method, path, body, headers: { Origin: DASHBOARD } });
    expect(res.status).toBe(status);
    expect(res.headers["access-control-allow-origin"]).toBe(DASHBOARD);
    expect(res.headers.vary).toBe("Origin");
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("sends no CORS headers to other origins, but answers", async () => {
    const res = await request(t.port, { path: "/api/v1/info", headers: { Origin: "https://evil.example" } });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers preflights with Private Network Access", async () => {
    const res = await request(t.port, {
      method: "OPTIONS",
      path: "/api/v1/scan",
      headers: {
        Origin: DASHBOARD,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
        "Access-Control-Request-Private-Network": "true",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers).toMatchObject({
      "access-control-allow-origin": DASHBOARD,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "600",
      "access-control-allow-private-network": "true",
    });
  });

  it("answers preflights from other origins without CORS headers", async () => {
    const res = await request(t.port, {
      method: "OPTIONS",
      path: "/api/v1/info",
      headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "GET" },
    });
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["access-control-allow-methods"]).toBeUndefined();
  });

  it("answers OPTIONS on unknown paths with 404", async () => {
    const res = await request(t.port, { method: "OPTIONS", path: "/nope", headers: { Origin: DASHBOARD } });
    expect(res.status).toBe(404);
    expect(res.headers["access-control-allow-origin"]).toBe(DASHBOARD);
  });
});

describe("rate limit (§4.3)", () => {
  let t: TestServer;
  afterEach(() => t.close());

  it("returns the last result within 5 s as cached", async () => {
    t = await startServer([agama("agama.local")]);
    const body = JSON.stringify({ durationMs: 1000 });
    const first = (await request(t.port, { method: "POST", path: "/api/v1/scan", body })).json();
    const started = Date.now();
    const second = (await request(t.port, { method: "POST", path: "/api/v1/scan", body })).json();
    expect(Date.now() - started).toBeLessThan(500);
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.finishedAt).toBe(first.finishedAt);
  });

  it("joins a running scan", async () => {
    t = await startServer([agama("agama.local")]);
    const [a, b] = await Promise.all([
      request(t.port, { method: "POST", path: "/api/v1/scan", body: '{"durationMs": 1000}' }),
      request(t.port, { method: "POST", path: "/api/v1/scan", body: '{"durationMs": 3000}' }),
    ]);
    expect(a.json()).toEqual(b.json());
    expect(a.json().cached).toBe(false);
  });
});

describe("non-loopback --host", () => {
  it("does not check the Host header", async () => {
    const t = await startServer([agama("agama.local")], { host: "127.0.0.1" });
    try {
      expect((await request(t.port, { path: "/api/v1/info", headers: { Host: "foo" } })).status).toBe(421);
    } finally {
      await t.close();
    }
    const open = await startServer([agama("agama.local")], { host: "0.0.0.0" });
    try {
      expect((await request(open.port, { path: "/api/v1/info", headers: { Host: "server.lan" } })).status).toBe(200);
      expect(open.server.baseUrl).toBe(`http://0.0.0.0:${open.port}`);
    } finally {
      await open.close();
    }
  });
});
