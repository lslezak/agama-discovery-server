import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { AccessPolicy, isLoopbackHost, normalizeOrigin } from "../../src/http/cors.js";

function request(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function policy(options: Partial<ConstructorParameters<typeof AccessPolicy>[0]> = {}) {
  const p = new AccessPolicy({ allowOrigins: ["*"], ...options });
  p.setPort(9580);
  return p;
}

describe("Host check (§8.2)", () => {
  it("accepts the loopback names with the listening port", () => {
    const p = policy();
    for (const host of ["localhost:9580", "127.0.0.1:9580", "[::1]:9580", "LOCALHOST:9580", "localhost.:9580"]) {
      expect(p.isHostAllowed(host), host).toBe(true);
    }
  });

  it("refuses other names, other ports and a missing Host", () => {
    const p = policy();
    for (const host of ["evil.example:9580", "localhost:80", "localhost", "127.0.0.2:9580", "", "localhost:9580:1"]) {
      expect(p.isHostAllowed(host), host).toBe(false);
    }
    expect(p.isHostAllowed(undefined)).toBe(false);
  });

  it("accepts names from --allow-host", () => {
    const p = policy({ allowHosts: ["My-Host"] });
    expect(p.isHostAllowed("my-host:9580")).toBe(true);
    expect(p.isHostAllowed("other:9580")).toBe(false);
  });

  it("is off for a non-loopback address without --allow-host", () => {
    expect(policy({ listenHost: "0.0.0.0" }).isHostAllowed("anything:1")).toBe(true);
    const restricted = policy({ listenHost: "0.0.0.0", allowHosts: ["server.lan"] });
    expect(restricted.isHostAllowed("server.lan:9580")).toBe(true);
    expect(restricted.isHostAllowed("other.lan:9580")).toBe(false);
  });

  it("accepts the port-less form on port 80", () => {
    const p = new AccessPolicy({ allowOrigins: ["*"] });
    p.setPort(80);
    expect(p.isHostAllowed("localhost")).toBe(true);
  });

  it("knows loopback addresses", () => {
    expect(isLoopbackHost(undefined)).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.1.2.3")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.1")).toBe(false);
  });
});

describe("origins (§8.3)", () => {
  it("normalizes origins", () => {
    expect(normalizeOrigin("https://Example.GitHub.io/")).toBe("https://example.github.io");
    expect(normalizeOrigin("http://localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeOrigin("https://example.org:443")).toBe("https://example.org");
    expect(normalizeOrigin("*")).toBe("*");
    for (const bad of [
      "example.org",
      "https://example.org/x",
      "https://u:p@example.org",
      "file:///x",
      "https://a/?q",
    ]) {
      expect(normalizeOrigin(bad), bad).toBeUndefined();
    }
  });

  it("sends * for any origin", () => {
    const p = policy();
    expect(p.corsHeaders(request({ origin: "https://anything.example" }))).toEqual({
      "Access-Control-Allow-Origin": "*",
    });
    expect(p.corsHeaders(request({}))).toEqual({});
  });

  it("echoes an allowed origin with Vary", () => {
    const p = policy({ allowOrigins: ["https://dash.example"] });
    expect(p.corsHeaders(request({ origin: "https://dash.example" }))).toEqual({
      "Access-Control-Allow-Origin": "https://dash.example",
      Vary: "Origin",
    });
    expect(p.corsHeaders(request({ origin: "https://evil.example" }))).toEqual({});
    expect(p.isOriginAllowed("https://evil.example")).toBe(false);
  });

  it("recognizes the server's own origin from the Host header", () => {
    const p = policy({ allowOrigins: ["https://dash.example"] });
    expect(p.isSameOrigin("http://localhost:9580", "localhost:9580")).toBe(true);
    expect(p.isSameOrigin("http://[::1]:9580", "[::1]:9580")).toBe(true);
    expect(p.isSameOrigin("http://localhost", "localhost:80")).toBe(true);
    expect(p.isSameOrigin("http://localhost:9581", "localhost:9580")).toBe(false);
    expect(p.isSameOrigin("https://localhost:9580", "localhost:9580")).toBe(false);
    expect(p.isSameOrigin("http://localhost:9580", undefined)).toBe(false);
  });

  it("answers preflights, including Private Network Access", () => {
    const p = policy({ allowOrigins: ["https://dash.example"] });
    const headers = p.preflightHeaders(
      request({
        origin: "https://dash.example",
        "access-control-request-method": "POST",
        "access-control-request-private-network": "true",
      }),
    );
    expect(headers).toEqual({
      "Access-Control-Allow-Origin": "https://dash.example",
      Vary: "Origin",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type",
      "Access-Control-Max-Age": "600",
      "Access-Control-Allow-Private-Network": "true",
    });
    expect(p.preflightHeaders(request({ origin: "https://evil.example" }))).toEqual({});
    expect(headers).not.toHaveProperty("Access-Control-Allow-Credentials");
  });
});
