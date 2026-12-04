// Smoke test of the bundle (§10.3): starts `node dist/cli.js --fake …`,
// queries the REST API and the WebSocket, then stops it with SIGINT.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixture = fileURLToPath(new URL("../test/fixtures/two-instances.json", import.meta.url));

const port = await new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

const child = spawn(process.execPath, [cli, "--fake", fixture, "--port", String(port)], {
  stdio: ["ignore", "pipe", "inherit"],
});
let stdout = "";
child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
const exited = new Promise((resolve) => child.on("exit", resolve));

function fail(message) {
  console.error(`smoke test failed: ${message}\n--- output ---\n${stdout}`);
  child.kill("SIGKILL");
  process.exit(1);
}

const deadline = Date.now() + 10_000;
while (!stdout.includes("Press Ctrl+C to stop.")) {
  if (Date.now() > deadline) fail("the server did not start");
  await new Promise((r) => setTimeout(r, 50));
}

const base = `http://localhost:${port}/api/v1`;
const info = await (await fetch(`${base}/info`)).json();
if (info.service !== "agama-discovery-server" || info.source !== "fake")
  fail(`unexpected info ${JSON.stringify(info)}`);
const { instances } = await (await fetch(`${base}/instances`)).json();
if (instances.length !== 2) fail(`expected 2 instances, got ${instances.length}`);

const hello = await new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://localhost:${port}/api/v1/events`);
  ws.onmessage = (e) => {
    resolve(JSON.parse(e.data));
    ws.close();
  };
  ws.onerror = () => reject(new Error("WebSocket error"));
}).catch((e) => fail(e.message));
if (hello.type !== "hello" || hello.instances.length !== 2) fail(`unexpected hello ${JSON.stringify(hello)}`);

child.kill("SIGINT");
const code = await exited;
if (code !== 0) fail(`exit code ${code} after SIGINT`);
console.log(`smoke test passed (version ${info.version}, ${instances.length} instances)`);
