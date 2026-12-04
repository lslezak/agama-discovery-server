# Changelog

All notable changes to this project are documented here. The project follows
[semantic versioning](https://semver.org/). The REST and WebSocket API version (`apiVersion`) is
separate and changes only on breaking API changes.

## 0.1.2 (unreleased)

- Add "npm run watch" for automtic rebuild, "npm run dev" builds only once

## 0.1.1

Small update:

- Changed the default origin to `https://lslezak.github.io`.

## 0.1.0

First version:

- mDNS browsing of `_agama._sub._https._tcp.local` on every IPv4 interface, with follow-up
  queries, goodbyes and the staleness rules.
- REST API `/api/v1` (`info`, `instances`, `scan`), status page, WebSocket event stream.
- Origin allow-list (default `*` during the development phase), `Host` check against DNS
  rebinding, request limits.
- `scan` command, fake source (`--fake`), JSON logs.
