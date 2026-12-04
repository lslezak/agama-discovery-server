# Agama discovery server

A small local web server that finds [Agama](https://github.com/agama-project/agama) installer
instances in your local network through their mDNS (Bonjour/Avahi) announcements, and offers
them to the **Agama Dashboard** over a REST API and a WebSocket event stream.

Browsers cannot browse mDNS, so the dashboard cannot find Agama machines by itself. Run this
server on the machine where you use the dashboard, and the dashboard lists the instances it
finds, ready to be added.

## Quick start

```sh
npx agama-discovery-server@latest
```

- On the first run, npx asks "Ok to proceed?" before it downloads the package. Answer `y`.
- `@latest` makes npx check for a newer release. Without it, npx keeps using the version it
  cached first.

Then open the Agama Dashboard. It finds the server at `http://localhost:9580` automatically.
The server also has a status page for people at <http://localhost:9580/>.

```
Agama discovery server 0.1.0
  API:      http://localhost:9580/api/v1  (status page: http://localhost:9580/)
  Origins:  https://lslezak.github.io
  mDNS:     browsing _agama._sub._https._tcp.local on all interfaces
Open the Agama Dashboard; it finds this server automatically. Press Ctrl+C to stop.

10:15:02  found  agama-2.local  192.168.1.120
10:31:40  lost   agama.local    (goodbye)
```

To check the network once, without a server:

```sh
npx agama-discovery-server@latest scan
```

## Requirements

- Node.js 22 or newer. Nothing else: no root rights, no Avahi or Bonjour installation.
- The Agama machines must be in a network segment this machine is attached to. mDNS does not
  cross routers (see [Troubleshooting](#troubleshooting)).

## Options

```
agama-discovery-server [serve] [options]   run the discovery server
agama-discovery-server scan [options]      scan once, print the result and exit
```

| Option                      | Environment variable                        | Default                     | Meaning                                                                                   |
| --------------------------- | ------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------- |
| `--port <n>`                | `AGAMA_DISCOVERY_PORT`                      | `9580`                      | HTTP port. The dashboard's discovery server address must use the same port.               |
| `--host <addr>`             | `AGAMA_DISCOVERY_HOST`                      | `127.0.0.1` and `::1`       | Listening address (see [Security](#security)).                                            |
| `--allow-origin <origin>`   | `AGAMA_DISCOVERY_ORIGINS` (comma-separated) | `https://lslezak.github.io` | Allowed web page origins, repeatable. Replaces the default. `*` allows any (for testing). |
| `--allow-host <name>`       |                                             |                             | Extra allowed `Host` header names, repeatable.                                            |
| `--interface <addr>`        | `AGAMA_DISCOVERY_INTERFACE`                 | all                         | Network interface for mDNS, by its IPv4 address.                                          |
| `--refresh <duration>`      |                                             | `60s`                       | Query interval, at least `10s`.                                                           |
| `--stale-after <duration>`  |                                             | `150s`                      | An instance not heard of for this long is shown as stale.                                 |
| `--expire-after <duration>` |                                             | `10m`                       | An instance not heard of for this long is removed.                                        |
| `--fake <file>`             |                                             |                             | Read instances from a JSON file instead of mDNS (tests, demos).                           |
| `--log-level <level>`       | `AGAMA_DISCOVERY_LOG_LEVEL`                 | `info`                      | `error`, `warn`, `info` or `debug` (`debug` logs every mDNS packet).                      |
| `--json-logs`               |                                             | off                         | Print every output line as a JSON object.                                                 |
| `--version`, `--help`       |                                             |                             |                                                                                           |

`scan` takes `--duration <duration>` (default `3s`, `1s` to `30s`), `--json`, `--interface`,
`--fake`, `--log-level` and `--json-logs`.

Durations accept `500ms`, `30s`, `10m`, `1h`, or a number of seconds.

Exit codes: `0` ok (also after Ctrl+C, and when the server is already running), `1` the port is
in use or cannot be bound, `2` usage error (also an invalid `--fake` file), `3` `scan` found
nothing.

### Fake source

`--fake <file>` serves instances from a JSON file instead of the network. The server watches
the file: saving a change produces the matching events (found, updated, lost). `port` defaults
to 443 and `txt` to `{}`.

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

## API

The full description is in [SPECIFICATION.md](SPECIFICATION.md) (§5, §6). In short:

| Request                 | Answer                                                                       |
| ----------------------- | ---------------------------------------------------------------------------- |
| `GET /api/v1/info`      | Service name, version, `apiVersion` (1), source, mDNS state.                 |
| `GET /api/v1/instances` | `{"instances": [...], "scanning": false, "lastScan": null}`                  |
| `POST /api/v1/scan`     | Runs a scan (body `{"durationMs": 3000}` optional) and answers when it ends. |
| `GET /api/v1/events`    | WebSocket: a `hello` with the full state, then change events.                |
| `GET /`                 | Status page for people.                                                      |

An instance looks like this:

```json
{
  "id": "agama installer (https://agama-2.local)._https._tcp.local",
  "name": "Agama Installer (https://agama-2.local)",
  "host": "agama-2.local",
  "hostname": "agama-2",
  "port": 433,
  "url": "https://agama-2.local",
  "addresses": [{ "address": "192.168.1.120", "family": "IPv4", "scope": "private" }],
  "txt": {},
  "state": "active",
  "firstSeen": "2026-12-04T10:15:02.120Z",
  "lastSeen": "2026-12-04T10:21:44.873Z"
}
```

`url` leaves out the port when it is 443, or 433 (announced by older Agama images because of a
bug). WebSocket events are `instanceFound`, `instanceUpdated`, `instanceLost`, `scanStarted`,
`scanFinished`, `mdnsState`, `keepalive` (every 25 s) and `error`. Every message after `hello`
carries a `seq` number. Send `{"type": "scan"}` to start a scan. A scan requested within 5 s
of the end of the last one starts nothing; the requester gets the last `scanFinished` again,
with `"cached": true`.

Errors are Problem Details (RFC 9457).

## Security

- The server listens on the loopback interface only (`127.0.0.1` and `::1`). It is read-only,
  stores nothing and never connects to the Agama instances.
- Requests whose `Host` header is not `localhost`, `127.0.0.1` or `[::1]` with the server's port
  are refused (`421`), which blocks DNS rebinding attacks. Allow more names with `--allow-host`.
- **Allowed origins:** by default only the Agama Dashboard at `https://lslezak.github.io` may
  read the server from a browser. Other web pages get no CORS headers, so the browser hides the
  answers from them, and their WebSocket connections are refused (`403`). The server's own status
  page always works.
- **Testing with other pages:** to use the server from a dashboard running elsewhere, for example
  a development build, allow its origin:

  ```sh
  npx agama-discovery-server@latest --allow-origin http://localhost:8080
  ```

  `--allow-origin '*'` allows every web page (quote the `*` for the shell). Use it for testing
  only: any page you open could then read the list of Agama instances in your network. The
  server prints a warning when it runs with `*`.

- `--host 0.0.0.0` (for example in a container) makes the server reachable from every machine in
  the network. The `Host` check is then off unless `--allow-host` names are given.
- No telemetry and no update checks. The only network traffic is mDNS on UDP port 5353 and the
  HTTP server.

## Troubleshooting

Run `npx agama-discovery-server scan --log-level debug` to see every mDNS packet.

- **Nothing is found on Linux with firewalld:** incoming mDNS answers may be dropped. Allow mDNS:
  `sudo firewall-cmd --add-service=mdns` (add `--permanent` to keep it).
- **Windows:** the first start shows the firewall prompt for Node.js. Allow private networks.
- **macOS:** works next to mDNSResponder, which shares UDP port 5353.
- **WSL2** with the default NAT networking gets no multicast from the LAN. Use mirrored
  networking or run the server on Windows.
- **Containers** need host networking (`--network host`) and `--host 0.0.0.0`.
- **mDNS does not cross routers.** The Agama machines must be in a network segment this machine
  is attached to. That includes VMs on a virtual bridge of the same host (for example libvirt's
  `virbr0`), but not VMs behind another machine's NAT.
- **"mDNS is not available"** at start: the server keeps running, reports `mdnsReady: false`
  with the reason, and retries every 30 s.
- A machine switched off without a goodbye is shown as stale after 150 s and removed after 10
  minutes.

## Development

```sh
npm install
npm run dev -- --fake test/fixtures/two-instances.json   # run from sources
npm run watch -- --fake test/fixtures/two-instances.json # the same, restarted on source changes
npm test                                                 # unit and integration tests (Vitest)
npm run lint                                             # ESLint and Prettier
npm run build                                            # type check and bundle into dist/cli.js
npm run smoke                                            # start the bundle with --fake and query it
```

The multicast integration test publishes a fake Agama service with `bonjour-service`. It skips
itself where multicast does not work; set `SKIP_MULTICAST=1` to skip it explicitly.

Releases: push a `v*` tag matching the `package.json` version; GitHub Actions publishes to npm
through trusted publishing (no npm token stored in GitHub), with provenance.

## License

MIT. The bundled dependencies and their licenses are listed in `THIRD-PARTY-NOTICES.md`.
