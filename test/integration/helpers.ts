import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { FakeSource } from "../../src/discovery/fake.js";
import { DiscoveryServer, type DiscoveryServerOptions } from "../../src/server.js";

export interface FakeInstance {
  name: string;
  host: string;
  port?: number;
  addresses: string[];
  txt?: Record<string, string>;
}

export function agama(host: string, addresses = ["127.0.0.1"], port?: number): FakeInstance {
  return { name: `Agama Installer (https://${host})`, host, addresses, ...(port ? { port } : {}) };
}

export class TempDir {
  constructor(readonly path: string) {}
  static async create(): Promise<TempDir> {
    return new TempDir(await mkdtemp(join(tmpdir(), "agama-discovery-test-")));
  }
  file(name: string): string {
    return join(this.path, name);
  }
  async write(name: string, content: unknown): Promise<string> {
    const file = this.file(name);
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
    return file;
  }
  async remove(): Promise<void> {
    await rm(this.path, { recursive: true, force: true });
  }
}

export interface TestServer {
  server: DiscoveryServer;
  port: number;
  fakeFile: string;
  dir: TempDir;
  setInstances(instances: FakeInstance[] | string): Promise<void>;
  close(): Promise<void>;
}

export async function startServer(
  instances: FakeInstance[],
  options: Partial<DiscoveryServerOptions> = {},
): Promise<TestServer> {
  const dir = await TempDir.create();
  const fakeFile = await dir.write("fake.json", { instances });
  const source = new FakeSource(fakeFile, { debounceMs: 10 });
  // Most tests use any origin; the ones about origins set their own list.
  const server = new DiscoveryServer({ source, port: 0, allowOrigins: ["*"], ...options });
  await server.start();
  return {
    server,
    port: server.port,
    fakeFile,
    dir,
    setInstances: async (list) => {
      await dir.write("fake.json", typeof list === "string" ? list : { instances: list });
    },
    close: async () => {
      await server.stop();
      await dir.remove();
    },
  };
}

export interface Response {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json<T = Record<string, unknown>>(): T;
}

export function request(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    host?: string;
  } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: options.host ?? "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: { Host: `localhost:${port}`, ...options.headers },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode!, headers: res.headers, body, json: () => JSON.parse(body) }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

export interface Message {
  type: string;
  seq: number;
  [key: string]: unknown;
}

/** A WebSocket client that queues the received messages. */
export class Client {
  readonly messages: Message[] = [];
  private waiters: (() => void)[] = [];
  private read = 0;
  closeCode: number | undefined;

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      this.messages.push(JSON.parse(data.toString()) as Message);
      this.wake();
    });
    ws.on("close", (code) => {
      this.closeCode = code;
      this.wake();
    });
  }

  static connect(port: number, options: { origin?: string; host?: string } = {}): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events`, {
        origin: options.origin,
        headers: { Host: options.host ?? `localhost:${port}` },
      });
      const client = new Client(ws);
      ws.once("open", () => resolve(client));
      ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.once("error", reject);
    });
  }

  private wake() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  /** The next unread message, optionally skipping until one of the given type. */
  async next(type?: string, timeoutMs = 5000): Promise<Message> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (this.read < this.messages.length) {
        const message = this.messages[this.read++]!;
        if (!type || message.type === type) return message;
      }
      if (this.closeCode !== undefined) throw new Error(`closed (${this.closeCode}) while waiting for ${type}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout waiting for ${type ?? "a message"}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  send(data: unknown) {
    this.ws.send(typeof data === "string" ? data : JSON.stringify(data));
  }

  closed(timeoutMs = 5000): Promise<number> {
    if (this.closeCode !== undefined) return Promise.resolve(this.closeCode);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for close")), timeoutMs);
      this.ws.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  close() {
    this.ws.terminate();
  }
}

/** A raw upgrade attempt; resolves with the HTTP status of a refusal (or 101). */
export function upgradeStatus(port: number, headers: Record<string, string>, path = "/api/v1/events"): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        Host: `localhost:${port}`,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode!);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on("error", reject);
    req.end();
  });
}

/** A free TCP port on 127.0.0.1. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}
