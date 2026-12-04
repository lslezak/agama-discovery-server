import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TempDir, agama, freePort, request } from "./helpers.js";

const CLI = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

interface Run {
  child: ChildProcess;
  stdout: string;
  stderr: string;
  exit: Promise<number | null>;
  waitFor(text: string | RegExp, stream?: "stdout" | "stderr", timeoutMs?: number): Promise<void>;
}

function run(args: string[], env: Record<string, string> = {}): Run {
  const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const result: Run = {
    child,
    stdout: "",
    stderr: "",
    exit: new Promise((resolve) => child.on("exit", (code) => resolve(code))),
    waitFor(text, stream = "stdout", timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        const matches = () => {
          const out = result[stream];
          return typeof text === "string" ? out.includes(text) : text.test(out);
        };
        if (matches()) return resolve();
        const timer = setTimeout(
          () => reject(new Error(`timeout waiting for ${text}; stdout: ${result.stdout}; stderr: ${result.stderr}`)),
          timeoutMs,
        );
        child[stream]!.on("data", () => {
          if (matches()) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    },
  };
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (result.stdout += d));
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (result.stderr += d));
  return result;
}

describe("CLI (§9)", () => {
  let dir: TempDir;
  let fakeFile: string;
  const running: Run[] = [];
  const start = (args: string[], env?: Record<string, string>) => {
    const r = run(args, env);
    running.push(r);
    return r;
  };

  beforeAll(async () => {
    dir = await TempDir.create();
    fakeFile = await dir.write("fake.json", { instances: [agama("agama-2.local", ["127.0.0.1"], 9443)] });
  });
  afterEach(() => {
    for (const r of running.splice(0)) r.child.kill("SIGKILL");
  });
  afterAll(() => dir.remove());

  it("prints the version and the help", async () => {
    const version = start(["--version"]);
    expect(await version.exit).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const help = start(["--help"]);
    expect(await help.exit).toBe(0);
    expect(help.stdout).toContain("Usage:");
  });

  it.each([[["--bogus"]], [["--port", "x"]], [["scan", "--duration", "1m"]], [["--refresh", "1s"]]])(
    "exits with 2 and the usage for %j",
    async (args) => {
      const r = start(args);
      expect(await r.exit).toBe(2);
      expect(r.stderr).toContain("error:");
      expect(r.stderr).toContain("Usage:");
    },
  );

  it("exits with 2 for an invalid environment value", async () => {
    const r = start([], { AGAMA_DISCOVERY_PORT: "nope" });
    expect(await r.exit).toBe(2);
  });

  it("exits with 2 for an invalid fake file at start", async () => {
    const bad = await dir.write("bad.json", '{"instances": [{"name": "x"}]}');
    const r = start(["--fake", bad, "--port", String(await freePort())]);
    expect(await r.exit).toBe(2);
    expect(r.stderr).toMatch(/Invalid fake file.*host/);
    const missing = start(["--fake", dir.file("missing.json")]);
    expect(await missing.exit).toBe(2);
  });

  it("serves, prints the startup block and found lines, and stops cleanly on SIGINT", async () => {
    const port = await freePort();
    const r = start(["--fake", fakeFile, "--port", String(port)]);
    await r.waitFor("Press Ctrl+C to stop.");
    await r.waitFor(/found\s+agama-2\.local\s+127\.0\.0\.1/);
    expect(r.stdout).toMatch(/^Agama discovery server \d+\.\d+\.\d+\n/);
    expect(r.stdout).toContain(`API:      http://localhost:${port}/api/v1  (status page: http://localhost:${port}/)`);
    expect(r.stdout).toContain("Origins:  https://lslezak.github.io\n");
    expect(r.stdout).not.toContain("Warning:");
    const info = await request(port, { path: "/api/v1/info" });
    expect(info.json().source).toBe("fake");
    r.child.kill("SIGINT");
    expect(await r.exit).toBe(0);
  });

  it("warns that --allow-origin * is for testing only", async () => {
    const port = await freePort();
    const r = start(["--fake", fakeFile, "--port", String(port), "--allow-origin", "*"]);
    await r.waitFor("Press Ctrl+C to stop.");
    expect(r.stdout).toContain("Origins:  *\n");
    expect(r.stdout).toContain(
      "Warning:  any web page can read this server (--allow-origin *). Use it for testing only.",
    );
    r.child.kill("SIGINT");
    expect(await r.exit).toBe(0);
  });

  it("reports an already running server and exits with 0", async () => {
    const port = await freePort();
    const first = start(["--fake", fakeFile, "--port", String(port)]);
    await first.waitFor("Press Ctrl+C to stop.");
    const second = start(["--fake", fakeFile, "--port", String(port)]);
    expect(await second.exit).toBe(0);
    expect(second.stdout).toContain(`Agama discovery server is already running at http://localhost:${port}`);
    first.child.kill("SIGTERM");
    expect(await first.exit).toBe(0);
  });

  it("exits with 1 when another program has the port", async () => {
    const port = await freePort();
    const other: Server = createServer((_req, res) => res.end("hello"));
    await new Promise<void>((resolve) => other.listen(port, "127.0.0.1", resolve));
    try {
      const r = start(["--fake", fakeFile, "--port", String(port)]);
      expect(await r.exit).toBe(1);
      expect(r.stderr).toContain(`Port ${port} is already in use by another program`);
      expect(r.stderr).toContain("--port");
    } finally {
      other.close();
    }
  });

  it("prints JSON log lines with --json-logs", async () => {
    const port = await freePort();
    const r = start(["--fake", fakeFile, "--port", String(port), "--json-logs"]);
    await r.waitFor('"msg":"found"');
    const lines = r.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({
      level: "info",
      msg: "started",
      source: "fake",
      api: `http://localhost:${port}/api/v1`,
    });
    expect(lines[1]).toMatchObject({ msg: "found", host: "agama-2.local", addresses: ["127.0.0.1"] });
  });

  describe("scan", () => {
    it("prints a table and exits with 0", async () => {
      const r = start(["scan", "--fake", fakeFile, "--duration", "1s"]);
      expect(await r.exit).toBe(0);
      expect(r.stdout).toMatch(/HOST\s+ADDRESSES\s+URL\nagama-2\.local\s+127\.0\.0\.1\s+https:\/\/agama-2\.local:9443/);
    });

    it("prints the JSON of §5.5 with --json", async () => {
      const r = start(["scan", "--fake", fakeFile, "--duration", "1s", "--json"]);
      expect(await r.exit).toBe(0);
      const result = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(result).toMatchObject({ cached: false, instances: [{ host: "agama-2.local", port: 9443 }] });
    });

    it("exits with 3 when nothing was found", async () => {
      const empty = await dir.write("empty.json", { instances: [] });
      const r = start(["scan", "--fake", empty, "--duration", "1s"]);
      expect(await r.exit).toBe(3);
      expect(r.stdout).toContain("No Agama instances found");
    });
  });
});
