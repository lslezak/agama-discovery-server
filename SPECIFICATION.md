# Agama Discovery Server – Specification

Status: draft 1, 2026-12-04. Nothing is implemented yet.

A small local web server that finds **Agama installer instances** in the local network through
their mDNS (Bonjour/Avahi) announcements. It offers the results over a REST API and a WebSocket
event stream. Its main client is the **Agama Dashboard**, a static web application that cannot
browse mDNS itself. The server is started with one command:

```sh
npx agama-discovery-server
```

This document is meant to live in its own Git repository. References to the Agama Dashboard
specification are written as "dashboard spec §N". They mean `SPECIFICATION.md` in the
agama-dashboard repository.

---

## 1. Introduction

### 1.1 Why a server

* Browsers cannot browse mDNS. A web page cannot list the `*.local` services in the network (dashboard
  spec §2.6).
* The dashboard cannot even probe guessed names such as `agama-2.local`. Every Agama instance has a
  self-signed certificate, so a probe of an existing instance fails exactly like a probe of a missing
  one (dashboard spec §2.5).
* The alternative, Agama change A3 (a discovery endpoint in Agama itself, dashboard spec §3), needs
  an Agama change and at least one instance that is already registered and logged in.

A process on the operator's machine has none of these limits. It can listen to the mDNS traffic
directly and tell the dashboard what it found. The dashboard then adds the instances as usual
(certificate acceptance, login).

### 1.2 Goals

* **Easy to start:** `npx agama-discovery-server` with Node.js installed. No configuration, no root
  rights, no system packages (Avahi tools are not needed), on Linux, macOS and Windows.
* **Easy to use from the dashboard:** the dashboard finds the server at a fixed default address.
  It reads a snapshot and then follows changes over one WebSocket (§6). The data is in a form the
  dashboard can use without extra lookups (§5).
* **Safe by default:** listens on the loopback interface only. Read-only, nothing stored (§8).
  Once the dashboard has its official address, only that origin may use the server from a browser.
  During development any origin may (§8.3, decision 2).
* **Small:** one package with no runtime dependencies to download (bundled, §10.2). Fast to fetch
  with `npx`.

### 1.3 Non-goals (v1)

* Talking to the Agama instances. The server never connects to their HTTPS API, never logs in and
  never proxies requests. Certificates, login and everything else stay in the dashboard.
* Announcing anything over mDNS. The server only listens and asks.
* Use from other machines. A browser on another machine cannot use the plain-HTTP server from an
  HTTPS dashboard (mixed content, §8.4). Serving HTTPS is a possible later extension (§13).
* Authentication. The data it serves is broadcast in the local network anyway (§8.1).
* Persistence. The list of instances lives in memory and starts empty on every start.
* Running as a system service. The user starts it when needed. Documenting a systemd user unit is
  a possible later addition.
* Other discovery methods (DHCP leases, network scanning).

### 1.4 Glossary

| Term | Meaning |
|---|---|
| Instance | One running Agama installer that announces itself over mDNS. |
| Service instance name | The mDNS name of the announced service, e.g. `Agama Installer (https://agama-2.local)`. |
| Host | The target host of the service (SRV record), e.g. `agama-2.local`. |
| Scan | An active search: queries are sent and answers are collected for a short time (§4.3). |
| Client | A program using the API. Usually the dashboard in a browser. |
| Dashboard origin | `scheme://host[:port]` of the page using the server, e.g. `https://<owner>.github.io`. |

---

## 2. Facts about Agama's mDNS announcement

From the Agama sources (`live/live-root/etc/avahi/services/agama.service`) and the dashboard spec
§2.6:

* The live image runs `avahi-daemon` and publishes this service:
  ```xml
  <name replace-wildcards="yes">Agama Installer (https://%h.local)</name>
  <service>
    <type>_https._tcp</type>
    <subtype>_agama._sub._https._tcp</subtype>
    <port>433</port>
  </service>
  ```
* **Type and subtype:** `_https._tcp` with the subtype `_agama`. Browsing the subtype
  `_agama._sub._https._tcp.local` (RFC 6763 §7.1) lists only Agama instances, not other HTTPS
  services such as printers or NAS devices.
* **Name:** `%h` is the Avahi host name, so the service name contains the real `.local` name, e.g.
  `Agama Installer (https://agama-2.local)` after a name conflict.
* **Port bug (Agama change A4):** the announced port is `433` instead of `443`. It is fixed
  upstream, but older images still announce `433`. Agama always serves HTTPS on 443 (§5.2).
* **No TXT records.** Agama announces no version or other metadata.
* **Host name changes:** the host name defaults to `agama`. Conflicts give `agama-2`, `agama-3`, …
  A user may also rename the machine in the Agama UI. Avahi then withdraws the old service (a
  "goodbye" with TTL 0) and announces one under the new name (dashboard spec §7.2.4). For the server
  this is one instance lost and another one found.
* **Avahi TTLs:** service records (PTR) have a TTL of 75 minutes, while host records (SRV, A, AAAA)
  have 2 minutes. A machine that is switched off sends no goodbye, so its records stay valid for up
  to 75 minutes. The server therefore uses its own staleness rules (§4.4) instead of the TTLs.

To verify on a real live image in milestone M1 (§12): that the subtype query is answered, and which
records the answer includes (SRV, A and AAAA as additional records, or separate queries needed).

---

## 3. Architecture

```
 ┌──────────────── operator's machine ────────────────┐
 │                                                    │        local network
 │  Browser: Agama Dashboard (https://…github.io)     │
 │     │  HTTP + WebSocket to http://localhost:9580   │
 │     ▼                                              │
 │  agama-discovery-server (Node.js)                  │   mDNS (UDP 5353,     ┌──────────────┐
 │    HTTP API ─ WebSocket ─ registry ─ mDNS browser ─┼── multicast) ────────►│ Agama live   │
 │                                                    │                       │ avahi-daemon │
 └────────────────────────────────────────────────────┘                       └──────────────┘
     Browser ─── HTTPS (as today, dashboard spec §7) ─────────────────────────► Agama API
```

Modules:

| Module | Job |
|---|---|
| `cli` | Parses arguments and environment (§9), starts the server or runs a one-off scan, prints the status. |
| `discovery/mdns` | Sends mDNS queries and turns answers into observations (name, host, port, addresses, goodbye). |
| `discovery/fake` | Reads observations from a JSON file instead of the network (§9.3), for tests and demos. |
| `registry` | The current list of instances. Merges observations, applies the staleness rules (§4.4), emits change events. |
| `http` | The REST API (§5), CORS and host checks (§8), the status page (§5.6). |
| `events` | The WebSocket endpoint (§6): snapshot, change events, scan requests, keepalives. |

### 3.1 Technology

* **Node.js ≥ 22**, TypeScript compiled to ES modules.
* **mDNS:** `bonjour-service` (MIT, pure JavaScript, uses `multicast-dns`). No native modules, no
  Avahi or Bonjour installation needed.
  * Its `Browser` sends the PTR query for the parent type (`_https._tcp.local`) even when `subtypes`
    is given. To query `_agama._sub._https._tcp.local` it can be created with
    `{ type: "https", name: "_agama._sub" }`, which builds exactly that query name. This relies on
    how the library joins the name, so a test must pin it.
  * If that does not work against a real instance (M1), the module uses `multicast-dns` directly:
    a PTR query for the subtype, then SRV/A/AAAA from the answer or from follow-up queries.
  * `Browser.expire()` follows the record TTLs (75 minutes for Agama). The registry's own rules
    replace it (§4.4).
* **HTTP:** Node's built-in `node:http`. There are only a few routes, so no framework is needed.
* **WebSocket:** `ws`. Node has a WebSocket client but no server.
* **Packaging:** one bundled file (esbuild) with all dependencies inside, so `npx` downloads a single
  small package (§10.2).

---

## 4. Discovery behaviour

### 4.1 What is browsed

* Default query: PTR `_agama._sub._https._tcp.local`.
* An answer for a service instance gives the name (PTR), the host and port (SRV), the addresses
  (A, AAAA) and the TXT data. Together these make one **observation**.
* Observations whose answer lacks SRV or addresses trigger follow-up queries for the missing
  records (SRV for the service name, A/AAAA for the host). Without a host the instance is not
  reported yet.
* **All interfaces:** the server joins the mDNS group (`224.0.0.251`) and sends its queries on
  every non-loopback IPv4 interface. That includes virtual bridges such as libvirt's `virbr0`, where
  test VMs often live.
  * A socket joins the group on one interface only (`multicast-dns`, and so `bonjour-service`,
    take a single `interface`). So the module opens one socket per interface.
  * Every 30 s it checks for new and removed interfaces, such as a VPN or a bridge that comes up.
  * The same instance heard on two interfaces is one observation (§4.4).
  * `--interface <address>` restricts all this to one interface (§9).
* IPv4 multicast is required. IPv6 mDNS (`ff02::fb`) is used where the library supports it, but is
  not required.

### 4.2 Continuous browsing

* On start the server sends the query immediately and again after 1 s and 3 s. UDP is lossy, and
  RFC 6762 §5.2 recommends repeats.
* After that it repeats the query every `--refresh` interval (default 60 s, minimum 10 s). Each
  answer refreshes the instances it names (`lastSeen`).
* This deliberately departs from RFC 6762 §5.2, which lets the interval of continuous queries
  grow up to an hour. A query per minute is one small packet. It is what lets the server notice
  machines that were switched off without a goodbye within minutes (§4.4).
* Unsolicited announcements are processed too, such as a newly booted instance announcing itself
  or a goodbye. So new instances usually appear within a second, without waiting for the next
  refresh.

### 4.3 Scans

A scan is an explicit, short search, started by a client (§5.5, §6.3) or by `agama-discovery-server
scan` (§9.2):

* It sends the query at 0 s and 1 s, then waits for the duration (default 3 s, between 1 s and
  30 s).
* Only one scan runs at a time. A scan requested while one is running joins it, and its result
  is the result of the running scan.
* The result is the registry's list after the scan. Instances that answered during the scan are
  marked `active` with a fresh `lastSeen`.
* Instances that answered neither query become `stale` right away, without waiting for
  `--stale-after`. Two unanswered queries are good evidence that a machine is gone. They are
  removed only by the normal expiry (§4.4), so a machine that missed one scan comes back as
  `active` with its next answer.
* Rate limit: a new scan starts at most every 5 s. A request within 5 s of the last scan's end
  returns that scan's result without querying again (`"cached": true`).

### 4.4 Instance lifecycle in the registry

| State | Condition | Event (§6.2) |
|---|---|---|
| (new) → `active` | First complete observation (name, host, at least one address). | `instanceFound` |
| `active` | Any answer or announcement for it. `lastSeen` is updated; changed host, port or addresses are merged. | `instanceUpdated`, only when something other than `lastSeen` changed |
| `active` → `stale` | No answer for `--stale-after` (default 150 s = 2.5 refresh intervals), or no answer to a scan (§4.3). | `instanceUpdated` (state) |
| `stale` → `active` | Seen again. | `instanceUpdated` (state) |
| → removed | Goodbye received (TTL 0 for its PTR). | `instanceLost`, reason `goodbye` |
| → removed | Not seen for `--expire-after` (default 10 min). | `instanceLost`, reason `expired` |

* `lastSeen` alone does not create an `instanceUpdated` event. Clients that show "last seen" read it
  from the snapshot or from the next real change. This keeps the event stream quiet in a stable
  network.
* Addresses are merged over all observations of the instance, for example when it answers on two
  interfaces. An address that was not reported for `--stale-after` is dropped from the list. This
  covers IPv6 privacy addresses that come and go.
* The registry holds at most 1,000 instances. Further new instances are ignored and a warning is
  logged once.

---

## 5. REST API

* Base path: `/api/v1`. Responses are JSON (`application/json; charset=utf-8`).
* Time values are ISO 8601 strings in UTC.
* Errors are Problem Details (RFC 9457), like Agama's API:
  `{"type": "about:blank", "title": "Not Found", "status": 404, "detail": "…"}`.
* Additions that do not break clients (new fields, new event types) keep `apiVersion` 1. Clients
  ignore unknown fields and event types. A breaking change gets `/api/v2`.

### 5.1 Instance object

```json
{
  "id": "agama installer (https://agama-2.local)._https._tcp.local",
  "name": "Agama Installer (https://agama-2.local)",
  "host": "agama-2.local",
  "hostname": "agama-2",
  "port": 433,
  "url": "https://agama-2.local",
  "addresses": [
    { "address": "192.168.1.120", "family": "IPv4", "scope": "private" },
    { "address": "fd00::5054:ff:fe12:3456", "family": "IPv6", "scope": "ula" },
    { "address": "fe80::5054:ff:fe12:3456", "family": "IPv6", "scope": "link-local" }
  ],
  "txt": {},
  "state": "active",
  "firstSeen": "2026-12-04T10:15:02.120Z",
  "lastSeen": "2026-12-04T10:21:44.873Z"
}
```

| Field | Meaning |
|---|---|
| `id` | Unique key: the service instance's full name, lower-cased (DNS names compare without case). It is stable while the instance keeps its name. A rename makes a new id (§2). |
| `name` | Service instance name as announced. |
| `host` | SRV target, without the trailing dot. |
| `hostname` | `host` without `.local`, matching Agama's `hostname.hostname` while the name is not taken (dashboard spec §7.2.4). |
| `port` | The port as announced (`433` on images with the A4 bug). |
| `url` | The URL to open: `https://<host>`, with `:<port>` only when the port is neither 443 nor 433 (§5.2). |
| `addresses` | All addresses seen, IPv4 first, then IPv6; within a family in the order first seen. `scope` is one of `loopback`, `link-local`, `private` (RFC 1918 and 100.64/10), `ula` (fc00::/7) or `global`. |
| `txt` | TXT key/value pairs as strings (empty for current Agama). |
| `state` | `active` or `stale` (§4.4). |
| `firstSeen`, `lastSeen` | When the instance was first and last heard of. |

The dashboard needs nothing else: it picks the address it prefers (its rules exclude link-local
addresses and prefer IPv4, dashboard spec §7.2.4), and `url` is what it pre-fills in its Add wizard.

### 5.2 Port rule

Agama serves its API on 443. The announced `433` is a known bug (A4), so `url` ignores it. Any other
announced port is kept in `url`, for example behind port forwarding or with the mock instances of
tests (§9.3). The raw `port` is always reported, so a client can apply its own rule. (The dashboard
currently ignores announced ports, dashboard spec §7.9.)

### 5.3 `GET /api/v1/info`

The client uses this to detect the server and its abilities:

```json
{
  "service": "agama-discovery-server",
  "version": "1.0.0",
  "apiVersion": 1,
  "startedAt": "2026-12-04T10:14:58.002Z",
  "source": "mdns",
  "query": "_agama._sub._https._tcp.local",
  "refreshSeconds": 60,
  "staleAfterSeconds": 150,
  "expireAfterSeconds": 600,
  "mdnsReady": true
}
```

* `source` is `mdns`, or `fake` with `--fake` (§9.3).
* `mdnsReady` is `false` while the multicast socket is not usable, for example when port 5353
  could not be bound. `problem` then carries the reason, e.g. `"problem": "Cannot join the mDNS
  multicast group on 192.168.1.10: …"`. A client shows it as a hint (§11.2).

### 5.4 `GET /api/v1/instances`

`{"instances": [ <instance>, … ], "scanning": false, "lastScan": "2026-12-04T10:20:01.000Z"}`.

Sorted by `hostname`, then `id`. `lastScan` is `null` before the first scan. Continuous browsing
(§4.2) does not count as a scan.

### 5.5 `POST /api/v1/scan`

Runs a scan (§4.3) and answers when it ends.

* Request body (optional): `{"durationMs": 3000}`. An empty body or `{}` uses the default. Values
  outside 1000–30000 are a `400`.
* Response: `{"startedAt": …, "finishedAt": …, "cached": false, "instances": [ … ]}`.
* Clients that use the WebSocket can start a scan there instead (§6.3) and follow its results as
  events.

### 5.6 `GET /` (status page)

A small HTML page for people, not for programs:
* the version;
* the allowed origins;
* the mDNS state;
* a table of the instances. The URL and each address link to the instance's HTTPS URL, so it
  can be opened by IP address when `.local` names do not resolve. IPv6 link-local addresses are
  plain text, because browsers do not accept zone ids in URLs;
* how to use the server from the dashboard.

It is self-contained, with no external resources. A small inline script, allowed by its hash in
the page's Content-Security-Policy (`connect-src 'self'`), watches the event stream (§6) and
reloads the page when the server reports a change (any event except `hello`, `keepalive` and
`error`). When the connection is lost, it retries every 5 s and reloads once it is back. With
scripts off, a `<noscript>` meta refresh reloads the page every 10 s. The server's own origin
(`http://` plus the `Host` header) may always open the event stream, whatever the allowed
origins. Any `Host` header check of §8.2 applies.

### 5.7 Other

* `OPTIONS` on every API path answers CORS preflights (§8.3).
* The CORS headers are sent on **every** response to an allowed origin, including errors (`400`,
  `404`, `413`, …). Otherwise a browser would report every error as a network failure, and the
  client could not read the Problem Details.
* Other methods are `405`, and unknown paths are `404`.
* Request bodies over 4 KiB are a `413`.

---

## 6. WebSocket event stream

`GET /api/v1/events` with a WebSocket upgrade. All messages are JSON text frames with a `type`.

### 6.1 Connection

* The server checks the `Origin` header against the allowed origins (§8.3). Browsers do not apply
  CORS to WebSockets, so this check is the only protection.
  * An origin that is not allowed is refused with `403` before the upgrade.
  * Browsers always send `Origin` on WebSocket upgrades. An upgrade without it comes from another
    kind of client (a script, a test) and is allowed.
* At most 32 connections at a time. Further upgrades get `503`.
* The first message is always a `hello` with the full state. Every later message has a `seq`
  number, increasing by one per connection, so a client can detect a lost message (none should be
  lost over TCP) and assert ordering in tests.

### 6.2 Server → client

| `type` | Fields | When |
|---|---|---|
| `hello` | `apiVersion`, `version`, `source`, `mdnsReady`, `instances` (snapshot as in §5.4), `scanning` | Right after connecting. |
| `instanceFound` | `instance` | A new instance (§4.4). |
| `instanceUpdated` | `instance` | Host, port, addresses, TXT or state changed. |
| `instanceLost` | `id`, `reason` (`goodbye` or `expired`) | The instance was removed. |
| `scanStarted` | `durationMs`, `requestedBy` (`this` or `other`) | A scan started (any client's). |
| `scanFinished` | `finishedAt`, `count` | The scan ended. Changes found during it were already sent as events. |
| `mdnsState` | `mdnsReady`, `problem` | The multicast socket broke or recovered. |
| `keepalive` | `time` | Every 25 s. Browsers do not expose WebSocket ping frames, so the client uses this to detect a dead connection (for example no message for 60 s). |
| `error` | `detail` | A client message was invalid. The connection stays open. |

Example:

```json
{"type": "instanceFound", "seq": 7, "instance": {"id": "agama installer (https://agama-2.local)._https._tcp.local", "…": "…"}}
```

### 6.3 Client → server

| `type` | Fields | Effect |
|---|---|---|
| `scan` | `durationMs` (optional, §5.5) | Starts or joins a scan (§4.3). The client gets `scanStarted` and `scanFinished` like everyone else. |

Unknown types and invalid JSON get an `error` message. Messages over 4 KiB close the connection
with code 1009.

### 6.4 Close

* On shutdown the server closes every connection with code 1001 ("going away").
* Clients reconnect with backoff (for example 1 s, doubling up to 30 s) and take the new `hello`
  as the full state.

---

## 7. Using the server from the Agama Dashboard

This section describes the intended integration so the API fits it. The dashboard changes belong
to the dashboard spec and are made there when this server exists.

### 7.1 User flow

1. The operator runs `npx agama-discovery-server` in a terminal. It prints the address and the
   allowed origins (§9.1).
2. The dashboard's Instances page detects the server (`GET /api/v1/info` at the configured address,
   default `http://localhost:9580`).
3. A "Discovered" section lists the instances that are not registered yet. Each has an **Add**
   button (the Add wizard with the URL and addresses pre-filled), and there is an **Add all**
   button. **Scan now** runs a scan (§6.3).
4. If the server is not running, the section shows a short hint instead: "Run `npx
   agama-discovery-server` to find Agama instances in your network automatically."

### 7.2 What the dashboard does

* **Detection:** `GET /api/v1/info` when the Instances page opens and every 30 s while it is open
  and not connected. With `apiVersion` 1 it opens the WebSocket. Other versions show "Update the
  discovery server".
* **Live list:** it keeps the `hello` snapshot and applies the events. Stale instances are shown
  greyed out. On close it reconnects (§6.4).
* **Matching:** an instance counts as already registered when its `host` or one of its addresses is
  among a registered instance's addresses (dashboard spec §7.9). The dashboard compares by host
  and IP, ignoring the port (§5.2).
* **Adding:** the Add wizard gets `url`, and the IP addresses as known addresses with source
  `discovery`. The certificate step (dashboard spec §7.2.2) follows as for a manual add.

### 7.3 Dashboard changes this needs (for the dashboard spec)

* **CSP:** `connect-src` must allow the server:
  `http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*`.
  * The port wildcard is there because the address is configurable.
  * IPv6 literals such as `[::1]` cannot be written reliably in CSP sources, so the dashboard's
    setting accepts only `localhost` and `127.0.0.1`.
* **Network boundaries** (dashboard spec §9.1): the discovery server becomes a third allowed peer,
  only at the configured loopback address. The e2e test for requests to other hosts must allow it.
* **Settings:** "Discovery server" with the address (default `http://localhost:9580`) and an on/off
  switch (default on).
* **§7.9 and A3:** the server replaces the need for A3. Discovery no longer needs an Agama change
  or an already registered instance. A3 may still be supported later as a second source.
* **Local network permission:** Chrome asks before a public site may reach loopback or private
  addresses (dashboard spec §4.1). The dashboard already explains that prompt. The discovery
  section shows the same explanation when the permission is not granted.
* **Tests:** the dashboard's e2e tests start the server with `--fake <file>` (§9.3) next to the mock
  Agama instances, so they need no multicast.

---

## 8. Security and privacy

### 8.1 Threat model

* The data is not secret. Anyone in the local network sees the same announcements. Still, an
  arbitrary web site the operator visits should not be able to map the network through the server.
* The server is read-only. It changes nothing on the instances or on the machine, and stores
  nothing.
* The main risks are web pages abusing the local server (CORS, DNS rebinding, WebSocket hijacking)
  and accidental exposure to the network.

### 8.2 Listening address and `Host` check

* By default it listens on loopback only: `127.0.0.1` and `::1`, port 9580.
  * If `::1` cannot be bound (IPv6 disabled), it listens on `127.0.0.1` alone and logs this at
    `debug`.
  * `--host` can change the address, for example `0.0.0.0` in a container. The startup message
    then warns that every machine in the network can query the server.
* **Already running:** if the port is taken and `GET /api/v1/info` on it answers as this service,
  the CLI prints "Agama discovery server is already running at http://localhost:9580" and exits
  with `0`. Otherwise the port is in use by something else (exit `1`, §9.1).
* **DNS rebinding protection:** when listening on loopback, a request whose `Host` header is not
  `localhost`, `127.0.0.1` or `[::1]` (with the listening port) is refused with `421 Misdirected
  Request`. This applies to HTTP and to WebSocket upgrades. Additional names can be allowed with
  `--allow-host`.
* With a non-loopback `--host` the `Host` check is off unless `--allow-host` names are given.
  Machines in the network reach the server by any name. In that case the server is reachable from
  the network anyway, so DNS rebinding adds nothing.

### 8.3 Origins (CORS and WebSocket)

* An allow-list of exact origins (`scheme://host[:port]`), or `*` for any origin.
  * **Development phase (until the dashboard has its official address):** the default is `*`. The
    startup output says that any web page can read the server (§9.1).
  * **Later:** the default becomes the official dashboard origin, and `*` is only for testing, with
    a warning (§14, decision 2). This must happen before the 1.0.0 release (§12).
  * `--allow-origin` replaces the default list. It is repeatable, one origin each.
  * With `*`, the response header is `Access-Control-Allow-Origin: *`, and WebSocket upgrades are
    accepted from any origin. The `Host` check (§8.2) still applies, so DNS rebinding stays
    blocked.
* Request from an allowed origin:
  * `Access-Control-Allow-Origin: <that origin>` and `Vary: Origin`;
  * for preflights: `Access-Control-Allow-Methods: GET, POST, OPTIONS`,
    `Access-Control-Allow-Headers: content-type` and `Access-Control-Max-Age: 600`;
  * `Access-Control-Allow-Private-Network: true` when the preflight carries
    `Access-Control-Request-Private-Network: true` (Chrome's Private Network Access preflight).
* Request from another origin: no CORS headers, so the browser blocks the response. The request
  itself is answered (it changes nothing), except for WebSocket upgrades, which are refused (§6.1).
* Requests without `Origin` (curl, scripts, the status page) are allowed. So are WebSocket
  upgrades from the server's own origin: the status page's script (§5.6).
* No cookies and no credentials. `Access-Control-Allow-Credentials` is never sent.

### 8.4 Browser rules that affect the design

* **Mixed content:** an HTTPS page may use `http://localhost`, `http://127.0.0.1` and `http://[::1]`.
  These are "potentially trustworthy" origins in Chrome and Firefox, for both fetch and `ws://`.
  That is why the server needs no TLS certificate. It is also why it is useful only on the operator's
  own machine.
* **Local network access:** Chrome asks the user before a public site may reach loopback or private
  addresses. The server cannot avoid that prompt. It only answers the related preflight (§8.3).
* **Safari** blocks `http://localhost` from HTTPS pages in some versions. Safari is best-effort for
  the dashboard anyway (dashboard spec §4.2).
* To verify in M2 with the dashboard served from GitHub Pages and from `http://localhost:5173`: in
  current Chromium and Firefox, fetch and WebSocket to `http://localhost:9580` work. Record the
  exact permission prompts.

### 8.5 Other

* No telemetry and no update checks. The only network traffic is mDNS on UDP 5353 and the HTTP
  server.
* Output streams (§9.1): the startup block and the found/lost lines go to stdout. Warnings,
  errors and debug logs go to stderr. They contain host names and addresses of discovered
  instances, and never request bodies.
* Limits: 4 KiB request bodies and WebSocket messages, 32 WebSocket connections, 1,000 instances,
  and one scan at a time with a rate limit (§4.3).

---

## 9. Command line

### 9.1 `agama-discovery-server [serve]` (default)

```
npx agama-discovery-server [options]
```

| Option | Environment variable | Default | Meaning |
|---|---|---|---|
| `--port <n>` | `AGAMA_DISCOVERY_PORT` | `9580` | HTTP port. The dashboard's discovery server address must use the same port (§7.3). |
| `--host <addr>` | `AGAMA_DISCOVERY_HOST` | loopback (`127.0.0.1` and `::1`) | Listening address (§8.2). |
| `--allow-origin <origin>` (repeatable) | `AGAMA_DISCOVERY_ORIGINS` (comma-separated) | `*` for now, later the official dashboard origin | Allowed origins, replacing the default (§8.3). |
| `--allow-host <name>` (repeatable) | – | – | Extra allowed `Host` names (§8.2). |
| `--interface <addr>` | `AGAMA_DISCOVERY_INTERFACE` | all | Network interface (by its IPv4 address) for mDNS. |
| `--refresh <duration>` | – | `60s` | Query interval (§4.2), at least `10s`. |
| `--stale-after <duration>` | – | `150s` | §4.4. |
| `--expire-after <duration>` | – | `10m` | §4.4. |
| `--fake <file>` | – | – | Fake source instead of mDNS (§9.3). |
| `--log-level <level>` | `AGAMA_DISCOVERY_LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug` (`debug` logs every mDNS packet summary). |
| `--json-logs` | – | off | Every output line, on stdout and stderr, is one JSON object (for scripts and service managers). |
| `--version`, `--help` | – | – | |

Durations accept `500ms`, `30s`, `10m`, or a number of seconds. Invalid options print the usage and
exit with code 2.

Startup output (stdout, for people):

```
Agama discovery server 1.0.0
  API:      http://localhost:9580/api/v1  (status page: http://localhost:9580/)
  Origins:  * (any web page can read this server; use --allow-origin to restrict it)
  mDNS:     browsing _agama._sub._https._tcp.local on all interfaces
Open the Agama Dashboard; it finds this server automatically. Press Ctrl+C to stop.

10:15:02  found  agama-2.local  192.168.1.120
10:31:40  lost   agama.local    (goodbye)
```

Exit codes:
* `0` after Ctrl+C or SIGTERM. It shuts down cleanly: closes the WebSockets (§6.4) and the HTTP
  server, and stops browsing. If that takes over 5 s, it exits anyway. A second Ctrl+C exits at
  once.
* `0` also when the server is already running (§8.2).
* `1` when the port is in use or cannot be bound. The message suggests `--port`.
* `2` for usage errors.

An mDNS problem, for example a blocked multicast group, does **not** stop the server. It keeps
serving, reports `mdnsReady: false` (§5.3) and retries every 30 s. Firewall hints are in §11.2.

### 9.2 `agama-discovery-server scan`

A one-off scan without a server, for troubleshooting and scripts:

```
npx agama-discovery-server scan [--duration 3s] [--interface <addr>] [--json]
```

It prints a table (host, addresses, URL), or the JSON of §5.5 with `--json`. Exit code `0` when at
least one instance was found, and `3` when none was found.

### 9.3 Fake source (`--fake <file>`)

For the dashboard's e2e tests, demos and development without Agama machines:

* The file holds observations. The registry fills in the rest (`id`, `hostname`, `url`, scopes,
  times):
  ```json
  {
    "instances": [
      {
        "name": "Agama Installer (https://agama-2.local)",
        "host": "agama-2.local",
        "port": 9443,
        "addresses": ["127.0.0.1"],
        "txt": {}
      }
    ]
  }
  ```
  `port` and `txt` are optional (default `443` and `{}`).
* An invalid file (JSON or fields) is reported on stderr. The last valid content stays in effect.
  At start an invalid file is a usage error (exit `2`).
* The server watches the file. Saving a changed file produces the matching `instanceFound`,
  `instanceUpdated` and `instanceLost` (reason `goodbye`) events, so tests can script changes.
* Scans finish after their duration without network traffic. `info.source` is `fake`.
* Staleness timers (§4.4) do not apply to fake instances.

---

## 10. Project

### 10.1 Repository layout

```
agama-discovery-server/
  SPECIFICATION.md  README.md  CHANGELOG.md  LICENSE
  package.json  package-lock.json  tsconfig.json  eslint.config.js
  src/
    cli.ts              # arguments, environment, serve/scan commands, startup output
    server.ts           # node:http server, routing, limits
    http/cors.ts        # origin allow-list, preflight, Host check (§8)
    http/routes.ts      # /api/v1/* (§5)
    http/statusPage.ts  # GET / (§5.6)
    events.ts           # WebSocket endpoint (§6)
    registry.ts         # instances, merging, staleness, change events (§4.4)
    model.ts            # Instance, Observation, address scopes, url rule (§5.1, §5.2)
    discovery/source.ts # interface: start, stop, query, on(observation | goodbye | state)
    discovery/mdns.ts   # bonjour-service / multicast-dns (§3.1, §4)
    discovery/fake.ts   # §9.3
  test/
    unit/ …  integration/ …  fixtures/ …
  .github/workflows/ci.yml  release.yml
```

### 10.2 Package

* npm package `agama-discovery-server`, **unscoped** (the name is free as of 2026-12-04). It is
  published from a personal npm account for now (§14, decision 3). A `0.x` release reserves the
  name early.
* `bin`: `{"agama-discovery-server": "dist/cli.js"}`, with a `#!/usr/bin/env node` line.
* `engines`: `{"node": ">=22"}`. The CLI checks the version at start and prints a clear message on
  older Node.js.
* `files`: `dist/`, `README.md`, `LICENSE`, `THIRD-PARTY-NOTICES.md`.
* **Bundled:** esbuild bundles `bonjour-service`, `multicast-dns`, `ws` and their dependencies into
  `dist/cli.js`. They are `devDependencies`, so `npx` installs one package with nothing else to
  resolve. The optional native add-ons of `ws` (`bufferutil`, `utf-8-validate`) are left out. The
  licenses of the bundled packages are collected in `THIRD-PARTY-NOTICES.md`.
* Target size: under 300 KB packed.
* License: **MIT** (§14, decision 4). The bundled dependencies are MIT-licensed too.
* Versioning: semantic versioning. The API version (§5) is separate and changes only on breaking
  API changes.

### 10.3 Development

* `npm run build` (tsc type check plus esbuild bundle), `npm run dev` (run from sources with watch),
  `npm run lint` (ESLint and Prettier, as in the dashboard), `npm test` (Vitest).
* CI (GitHub Actions) on Linux with Node 22 and 24: lint, type check, unit and integration tests,
  build, `npm pack`. It also runs a smoke test that starts `node dist/cli.js --fake …` and queries
  it.
* Release: a `v*` tag publishes to npm from GitHub Actions with provenance (`npm publish
  --provenance`).

### 10.4 README

The README is the user's entry point. It covers:

* **Quick start:** `npx agama-discovery-server@latest`.
  * On the first run, npx asks "Ok to proceed?" before it downloads the package; the user
    confirms the installation. The README does not suggest `-y`.
  * `@latest` makes npx check for a newer release. Without it, npx keeps reusing the version it
    cached first.
  * Then open the dashboard.
* **Requirements:** Node.js 22 or newer, and the Agama machines in the same network segment
  (§11.2).
* **Options** (§9), the **API** in short with a link to this specification, and the
  **troubleshooting** list of §11.2.
* **Security notes:** loopback only, the allowed origins (§8.3), and what `--host 0.0.0.0` means.

---

## 11. Testing

### 11.1 Automated

* **Unit tests:**
  * registry: found, merge, update, stale, expire, goodbye, address aging, the instance limit,
    non-responders of a scan becoming stale;
  * address scopes and the `url` rule (§5.2);
  * argument and duration parsing;
  * the origin and `Host` checks;
  * the event sequence numbers.

  Timers use fake clocks.
* **mDNS module:** fed with recorded mDNS packets (fixtures captured from a real Agama live image in
  M1). Covers:
  * subtype answers with and without additional records;
  * follow-up queries;
  * goodbye packets;
  * a renamed host.

  One test pins that the `bonjour-service` query name is `_agama._sub._https._tcp.local` (§3.1).
* **Integration:** the server is started on a random port with the fake source. Tests cover:
  * every REST endpoint and error case;
  * CORS headers for allowed and other origins, also on error responses;
  * preflights, including Private Network Access;
  * the `421` for a foreign `Host`;
  * a WebSocket from an allowed origin (`hello`, events after editing the fake file, `scan`,
    `keepalive` with a short test interval);
  * WebSocket refusal for a foreign origin;
  * the connection limit;
  * clean shutdown;
  * a second start on the same port reporting "already running";
  * an invalid fake file at start and while running.
* **Optional multicast test:** `bonjour-service` publishes a fake Agama service (`type: "https"`,
  subtype `agama`, port 433) on the same machine, and the server must find it and see its goodbye.
  It is skipped where multicast is unavailable (often in CI containers).
* **CLI:** `scan --json` against the published fake service, plus exit codes and usage errors.

### 11.2 Manual checks (README, "Troubleshooting")

* Against a real Agama live image in the same network: found within seconds of boot. Renaming in
  the Agama UI gives lost and found. Power-off gives stale after 150 s and lost after 10 min.
* On Linux with firewalld, incoming mDNS answers may be dropped. Fix:
  `firewall-cmd --add-service=mdns` (`--permanent` to keep it).
* Windows: the first start shows the firewall prompt for Node.js. Allow private networks.
* macOS: works next to mDNSResponder, which shares UDP 5353 through address reuse.
* WSL2 with the default NAT networking gets no multicast from the LAN. Use mirrored networking or
  run the server on Windows.
* Containers need host networking (`--network host`) and `--host 0.0.0.0`.
* mDNS does not cross routers. Agama machines must be in a network segment the server's machine is
  attached to. That includes VMs on a virtual bridge of the same host (for example libvirt's
  `virbr0`, §4.1), but not VMs behind another machine's NAT.

---

## 12. Milestones

| # | Content | Done when |
|---|---|---|
| M1 | mDNS prototype against a real Agama live image: decide between `bonjour-service` and `multicast-dns` (§3.1), one socket per interface (§4.1), record packet fixtures, confirm §2. | `scan` finds the test VM and reports its host and addresses, also with a second interface present (VPN, bridge). |
| M2 | Registry, REST API, CORS and `Host` checks, status page, fake source. Check the browser rules of §8.4. | Integration tests pass. A test page on another origin reads the API. |
| M3 | WebSocket events and scans over the socket. | Integration tests for §6 pass. |
| M4 | CLI polish (output, exit codes, environment), the `scan` command, README with troubleshooting. | Manual checks of §11.2 on Linux, plus at least one of macOS or Windows. |
| M5 | Bundling, CI, release workflow. Early `0.x` npm releases (default origin `*`). | `npx agama-discovery-server` works on a clean machine. |
| M6 | Release `1.0.0`: the default origin becomes the official dashboard origin (decision 2). | The dashboard is published, and its origin is the default. |
| – | Dashboard integration, in the dashboard repository (§7). | Dashboard spec updated, e2e tests with `--fake`. |

---

## 13. Open questions

1. **HTTPS for remote use** (later). An optional `--tls-cert/--tls-key` would let a dashboard on
   another machine use the server, at the cost of certificate handling. It is not needed while the
   server runs next to the browser.
2. **Avahi backend** (later). On Linux hosts with `avahi-daemon`, its D-Bus API could replace raw
   multicast. That would avoid firewall issues, but adds a D-Bus dependency.

---

## 14. Decisions

Resolved on 2026-12-04:

| # | Topic | Decision | Applied in |
|---|---|---|---|
| 1 | Default port | `9580`, changeable with `--port` (or `AGAMA_DISCOVERY_PORT`). It is unregistered with IANA and stays clear of the dashboard's test ports (9443–9460). | §8.2, §9.1, §7 |
| 2 | Default allowed origin | `*` during the development phase. Before 1.0.0 it changes to the official dashboard origin, and `*` becomes a testing option with a warning. | §1.2, §8.3, §9.1, §12 |
| 3 | npm package name and owner | Unscoped `agama-discovery-server`, published from a personal npm account for now. Unscoped keeps the command short (`npx agama-discovery-server`). It can later move to another account or an organisation with npm's ownership tools without changing its name. A scope would tie the name to its owner: `@<user>/…` would need a new package name, and a deprecation of the old one, when it moves. | §10.2 |
| 4 | License | MIT. | §10.2 |
