import { createHash } from "node:crypto";
import { addressUrl, type Instance, type InstanceAddress } from "../model.js";

export interface StatusPageData {
  version: string;
  origins: string;
  source: "mdns" | "fake";
  query: string;
  mdnsReady: boolean;
  problem?: string;
  instances: Instance[];
  scanning: boolean;
  lastScan: string | null;
  /** The base URL clients use, e.g. http://localhost:9580 */
  baseUrl: string;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/**
 * The only script of the status page: it watches the event stream and reloads the page when the
 * server reports a change. A lost connection is retried; the page reloads once it is back,
 * because events may have been missed in between.
 */
const STATUS_PAGE_SCRIPT = `
(() => {
  const status = document.getElementById("live");
  const ignored = ["hello", "keepalive", "error"];
  let lost = false;
  let reload;
  const connect = () => {
    const ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/api/v1/events");
    ws.onmessage = (event) => {
      const type = JSON.parse(event.data).type;
      if (lost || !ignored.includes(type)) reload ??= setTimeout(() => location.reload(), 300);
    };
    ws.onopen = () => (status.textContent = "This page updates when the server reports a change.");
    ws.onclose = () => {
      lost = true;
      status.textContent = "The connection to the server is lost. Retrying\u2026";
      setTimeout(connect, 5000);
    };
  };
  connect();
})();
`;

const SCRIPT_HASH = createHash("sha256").update(STATUS_PAGE_SCRIPT).digest("base64");

/**
 * Content-Security-Policy of the status page: no external resources, only its own inline
 * script (by hash), which may connect to this server's WebSocket.
 */
export const STATUS_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; " +
  `script-src 'sha256-${SCRIPT_HASH}'; connect-src 'self'; base-uri 'none'; form-action 'none'`;

/**
 * An address as a link to the instance's HTTPS URL. IPv6 link-local addresses stay plain text:
 * they need a zone (interface) id, which browsers do not accept in URLs.
 */
function addressLink(a: InstanceAddress, port: number): string {
  const text = `${escapeHtml(a.address)} <small>(${escapeHtml(a.scope)})</small>`;
  if (a.family === "IPv6" && a.scope === "link-local") {
    return `<span title="Browsers cannot open IPv6 link-local addresses">${text}</span>`;
  }
  return `<a href="${escapeHtml(addressUrl(a.address, port))}" target="_blank" rel="noreferrer">${text}</a>`;
}

/**
 * The status page for people (§5.6). Self-contained; it reloads when the event stream reports a
 * change, or every 10 s with scripts off.
 */
export function renderStatusPage(data: StatusPageData): string {
  const e = escapeHtml;
  const mdns =
    data.source === "fake"
      ? "Fake source (no network traffic)"
      : data.mdnsReady
        ? `Browsing <code>${e(data.query)}</code>`
        : `<strong class="bad">Not available</strong>${data.problem ? `: ${e(data.problem)}` : ""}`;
  const rows = data.instances
    .map(
      (i) => `<tr class="${i.state}">
  <td>${e(i.hostname)}</td>
  <td><a href="${e(i.url)}" target="_blank" rel="noreferrer">${e(i.url)}</a></td>
  <td>${i.addresses.map((a) => addressLink(a, i.port)).join("<br>")}</td>
  <td>${e(i.state)}</td>
  <td>${e(i.lastSeen)}</td>
</tr>`,
    )
    .join("\n");
  const table =
    data.instances.length > 0
      ? `<table>
<thead><tr><th>Host name</th><th>URL</th><th>Addresses</th><th>State</th><th>Last seen (UTC)</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`
      : `<p>No Agama instances found yet.</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<noscript><meta http-equiv="refresh" content="10"></noscript>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agama discovery server</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; color: #222; background: #fff; max-width: 60rem; }
  h1 { font-size: 1.5rem; }
  h2 { font-size: 1.15rem; margin-top: 2rem; }
  dt { font-weight: 600; float: left; clear: left; width: 9rem; }
  dd { margin: 0 0 0.4rem 9rem; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 0.35rem 0.6rem; border-bottom: 1px solid #ddd; vertical-align: top; }
  tr.stale { color: #888; }
  small { color: #666; }
  .bad { color: #b00020; }
  code { background: #f3f3f3; padding: 0 0.2rem; }
  @media (prefers-color-scheme: dark) {
    body { color: #ddd; background: #1b1b1b; }
    th, td { border-color: #444; }
    code { background: #333; }
    small, tr.stale { color: #999; }
    a { color: #8ab4f8; }
  }
</style>
</head>
<body>
<h1>Agama discovery server</h1>
<dl>
  <dt>Version</dt><dd>${e(data.version)}</dd>
  <dt>API</dt><dd><code>${e(data.baseUrl)}/api/v1</code></dd>
  <dt>Allowed origins</dt><dd>${data.origins === "*" ? "<code>*</code> (any web page; for testing only)" : e(data.origins)}</dd>
  <dt>mDNS</dt><dd>${mdns}</dd>
  <dt>Last scan</dt><dd>${data.scanning ? "running now" : data.lastScan ? e(data.lastScan) : "none yet"}</dd>
</dl>
<h2>Instances (${data.instances.length})</h2>
${table}
<h2>Using it from the Agama Dashboard</h2>
<p>Open the Agama Dashboard in this browser. It looks for this server at
<code>${e(data.baseUrl)}</code> and lists the instances it does not know yet in its
Instances page, ready to be added. If you started the server with another
<code>--port</code>, set the same address in the dashboard settings
("Discovery server").</p>
<p><small id="live">This page updates when the server reports a change.</small></p>
<noscript><p><small>Scripts are off, so this page reloads every 10 seconds.</small></p></noscript>
<script>${STATUS_PAGE_SCRIPT}</script>
</body>
</html>
`;
}
