// Optional: needs working IPv4 multicast on a non-loopback interface. Skipped
// where it is unavailable (often in CI containers) or with SKIP_MULTICAST=1.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Bonjour, type Service } from "bonjour-service";
import makeMdns from "multicast-dns";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MdnsSource, listIPv4Interfaces } from "../../src/discovery/mdns.js";
import type { Instance } from "../../src/model.js";
import { Registry } from "../../src/registry.js";

const CLI = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

/** Sends a query and checks that it comes back over the multicast loopback. */
async function multicastWorks(): Promise<boolean> {
  if (process.env.SKIP_MULTICAST || listIPv4Interfaces().length === 0) return false;
  const name = `probe-${randomBytes(4).toString("hex")}.local`;
  const mdns = makeMdns();
  try {
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      mdns.on("query", (q) => {
        if (q.questions.some((x) => x.name === name)) {
          clearTimeout(timer);
          resolve(true);
        }
      });
      mdns.on("error", () => resolve(false));
      mdns.query(name, "A");
    });
  } finally {
    mdns.destroy();
  }
}

function waitFor<T>(check: () => T | undefined, timeoutMs = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      const value = check();
      if (value !== undefined) return resolve(value);
      if (Date.now() > deadline) return reject(new Error("timeout"));
      setTimeout(poll, 50);
    };
    poll();
  });
}

describe("mDNS against a published service", () => {
  let available = false;
  let bonjour: Bonjour;
  const tag = randomBytes(3).toString("hex");
  const host = `agama-test-${tag}.local`;
  // bonjour-service turns the dots of the name into dashes.
  const name = `Agama Installer (https-//agama-test-${tag})`;

  beforeAll(async () => {
    available = await multicastWorks();
    if (available) bonjour = new Bonjour();
  });

  afterAll(() => bonjour?.destroy());

  it("finds the service and sees its goodbye", async (ctx) => {
    if (!available) ctx.skip();
    const source = new MdnsSource({ refreshMs: 60_000 });
    const registry = new Registry({ staleAfterMs: 150_000, expireAfterMs: 600_000 });
    const lost: string[] = [];
    source.on("observation", (o) => registry.observe(o));
    source.on("goodbye", (n) => registry.goodbye(n));
    registry.on("lost", (i, reason) => lost.push(`${i.host} ${reason}`));
    await source.start();
    let service: Service | undefined;
    try {
      expect(source.state.ready).toBe(true);
      service = bonjour.publish({ name, type: "https", port: 433, subtypes: ["agama"], host });
      const instance = await waitFor<Instance>(() => registry.list().find((i) => i.host === host));
      expect(instance).toMatchObject({ name, host, hostname: `agama-test-${tag}`, port: 433, url: `https://${host}` });
      expect(instance.addresses.length).toBeGreaterThan(0);
      await new Promise<void>((resolve) => service!.stop!(() => resolve()));
      service = undefined;
      await waitFor(() => (lost.includes(`${host} goodbye`) ? true : undefined));
      expect(registry.list().find((i) => i.host === host)).toBeUndefined();
    } finally {
      if (service) await new Promise<void>((resolve) => service!.stop!(() => resolve()));
      await source.stop();
    }
  });

  it("scan --json finds the service (CLI)", async (ctx) => {
    if (!available) ctx.skip();
    const service = bonjour.publish({ name: `${name} 2`, type: "https", port: 433, subtypes: ["agama"], host });
    try {
      await new Promise((r) => setTimeout(r, 500));
      const child = spawn(process.execPath, ["--import", "tsx", CLI, "scan", "--json", "--duration", "2s"], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
      expect(code).toBe(0);
      const result = JSON.parse(stdout) as { instances: Instance[] };
      expect(result.instances.find((i) => i.host === host)).toMatchObject({ port: 433, state: "active" });
    } finally {
      await new Promise<void>((resolve) => service.stop!(() => resolve()));
    }
  });
});
