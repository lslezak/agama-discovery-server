import { describe, expect, it } from "vitest";
import { UsageError, parseArgs, parseDuration } from "../../src/args.js";

describe("parseDuration", () => {
  it.each([
    ["500ms", 500],
    ["30s", 30_000],
    ["10m", 600_000],
    ["1h", 3_600_000],
    ["90", 90_000],
    ["1.5s", 1500],
    ["2M", 120_000],
  ])("%s is %d ms", (text, ms) => expect(parseDuration(text)).toBe(ms));

  it.each(["", "s", "10 minutes", "-5s", "1d", "abc"])("rejects %j", (text) => {
    expect(() => parseDuration(text)).toThrow(UsageError);
  });
});

describe("parseArgs", () => {
  it("has defaults", () => {
    expect(parseArgs([])).toEqual({
      command: "serve",
      port: 9580,
      host: undefined,
      allowOrigins: ["https://lslezak.github.io"],
      allowHosts: [],
      interface: undefined,
      fake: undefined,
      refreshMs: 60_000,
      staleAfterMs: 150_000,
      expireAfterMs: 600_000,
      logLevel: "info",
      jsonLogs: false,
    });
    expect(parseArgs(["serve"]).command).toBe("serve");
  });

  it("parses the server options", () => {
    const config = parseArgs([
      "--port=9600",
      "--host",
      "0.0.0.0",
      "--allow-origin",
      "https://example.github.io/",
      "--allow-origin",
      "http://localhost:5173",
      "--allow-host",
      "myhost",
      "--interface",
      "192.168.1.10",
      "--refresh",
      "30s",
      "--stale-after",
      "90s",
      "--expire-after",
      "5m",
      "--log-level",
      "debug",
      "--json-logs",
    ]);
    expect(config).toMatchObject({
      port: 9600,
      host: "0.0.0.0",
      allowOrigins: ["https://example.github.io", "http://localhost:5173"],
      allowHosts: ["myhost"],
      interface: "192.168.1.10",
      refreshMs: 30_000,
      staleAfterMs: 90_000,
      expireAfterMs: 300_000,
      logLevel: "debug",
      jsonLogs: true,
    });
  });

  it("reads the environment, overridden by options", () => {
    const env = {
      AGAMA_DISCOVERY_PORT: "9700",
      AGAMA_DISCOVERY_HOST: "127.0.0.1",
      AGAMA_DISCOVERY_ORIGINS: "https://a.example, https://b.example",
      AGAMA_DISCOVERY_INTERFACE: "10.0.0.1",
      AGAMA_DISCOVERY_LOG_LEVEL: "warn",
    };
    expect(parseArgs([], env)).toMatchObject({
      port: 9700,
      host: "127.0.0.1",
      allowOrigins: ["https://a.example", "https://b.example"],
      interface: "10.0.0.1",
      logLevel: "warn",
    });
    expect(parseArgs(["--port", "1234", "--allow-origin", "*"], env)).toMatchObject({
      port: 1234,
      allowOrigins: ["*"],
    });
  });

  it("parses the scan command", () => {
    expect(parseArgs(["scan"])).toEqual({
      command: "scan",
      durationMs: 3000,
      json: false,
      interface: undefined,
      fake: undefined,
      logLevel: "info",
      jsonLogs: false,
    });
    expect(parseArgs(["scan", "--duration", "10s", "--json"])).toMatchObject({ durationMs: 10_000, json: true });
  });

  it("handles --help and --version", () => {
    expect(parseArgs(["--help"])).toEqual({ command: "help" });
    expect(parseArgs(["-h"])).toEqual({ command: "help" });
    expect(parseArgs(["--version"])).toEqual({ command: "version" });
  });

  it.each([
    [["--bogus"]],
    [["--port"]],
    [["--port", "70000"]],
    [["--port", "abc"]],
    [["--refresh", "5s"]],
    [["--stale-after", "10m", "--expire-after", "5m"]],
    [["--allow-origin", "example.org"]],
    [["--allow-origin", "https://example.org/path"]],
    [["--interface", "eth0"]],
    [["--log-level", "verbose"]],
    [["--allow-host", "a b"]],
    [["scan", "--duration", "500ms"]],
    [["scan", "--duration", "31s"]],
    [["scan", "--port", "1"]],
    [["--json"]],
    [["unknown"]],
    [["scan", "extra"]],
    [["--fake", ""]],
  ])("rejects %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });

  it("rejects invalid environment values", () => {
    expect(() => parseArgs([], { AGAMA_DISCOVERY_PORT: "x" })).toThrow(/AGAMA_DISCOVERY_PORT/);
    expect(() => parseArgs([], { AGAMA_DISCOVERY_ORIGINS: "nope" })).toThrow(/AGAMA_DISCOVERY_ORIGINS/);
  });
});
