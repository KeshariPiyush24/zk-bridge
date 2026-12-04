# zk-bridge Architecture

## System Overview

```
Device (TCP 4370) ←→ zk-bridge (Docker/Wine + Node REST API) ←→ Cloud consumers
                         │
                    + bridge.yaml (single config file)
```

zk-bridge is a **REST API sidecar** for ZKTeco/eSSL biometric devices. It wraps the vendor's Windows COM SDK (`zkemkeeper.dll` + protocol DLLs) inside a Wine/Node.js Docker container so any machine (macOS, Linux, Windows) can control a biometric device over HTTP.

The device communicates over TCP port 4370 using the vendor's binary protocol. The bridge translates that protocol into REST, so **no Windows box is needed to run attendance, user management, configuration, or real-time monitoring**. If ePushServer (the vendor's own ADMS middleware) is handling push attendance, the bridge still serves as the programmatic device control plane.

## Portability

The Docker image runs on **any OS** (macOS, Linux, Windows via WSL2/Docker Desktop). The only runtime dependency is Docker. No compiler, no SDK installer, no Wine setup — `docker compose up -d` is the entire deployment.

For native Windows deployments (no Docker), the `server/` Node.js code can run directly with the COM SDK registered — but that path is untested on real Windows Server.

## Configuration

Single file: `bridge.yaml` (seeded from `bridge.example.yaml`). All knobs live here — server host/port, device registry with per-device overrides, API keys, the optional outbound push, and the optional two-way sync with CoreOne. No `.env` files, no `config/*.yaml` fragments.

## REST API

Full OpenAPI 3.1 spec at `/openapi.json`. All device routes follow RFC 7807 `problem+json` on errors.

### Core routes
- `GET/PUT /time`, `GET /status`, `GET /info`
- `GET/POST /users[/{n}]`, `GET/PUT /users/{n}/templates/{i}`,
- `GET/DELETE /attendance`, `GET /operation-logs`
- `PUT /enabled`, `POST /restart`

### Advanced routes (v1+)
- `GET/PUT /doors`, `GET /doors/state` — door access control
- `GET/PUT /bells` — bell schedules
- `GET/PUT /holidays` — holiday calendars
- `GET/PUT /settings?key=` — device system options
- `POST /sms` — send message to device display
- `POST /factory-reset` — factory reset (destructive)
- `POST /firmware` — firmware upload (destructive)
- `DELETE /attendance?since=...&until=...` — range delete
- `DELETE /users/{n}/templates/{i}` — single fingerprint deletion
- `POST /users:import` — CSV bulk user upload (body: CSV text, returns `{imported, updated, errors}`)

### Admin escape hatch
- `POST /sdk/{method}` — raw SDK call pass-through for any COM method

[Full route table → ROUTES.md](ROUTES.md) (auto-generated from source)

## Device Protocol

The bridge uses the vendor's COM SDK (zkemkeeper.dll + protocol DLLs) via a C++ worker (`zkworker.exe`) under Wine. The worker speaks the same binary protocol that the vendor's own middleware uses, so all device features are available. The Node.js server manages one worker per device, serializes calls, and provides the REST surface.

The device answers `false` to `ReadGeneralLogData`/`ReadAllUserID` when a table is empty — the bridge tolerates this via an explicit row-count check so an empty device reads as empty, not as a rejection.

## Deployment

`docker compose up -d` — the Docker image bundles Node.js, Wine, and the SDK. Health checks at `/healthz` and `/readyz`. Mount `bridge.yaml` at `/config/bridge.yaml`.

```yaml
# docker-compose.yml (minimal)
services:
  zk-bridge:
    image: zk-bridge:latest
    ports: ["8080:8080"]
    volumes:
      - ./bridge.yaml:/config/bridge.yaml:ro
    environment:
      - ZKB_CONFIG=/config/bridge.yaml
```

## Cloud Connectivity

For a cloud service to reach a zk-bridge running on a local network, use a **reverse tunnel**:

- **Cloudflare Tunnel** (`cloudflared`) — free, connects outbound to Cloudflare, exposes `bridge.yourapp.com → localhost:8080`. Add API-key auth to protect it.
- **ngrok** — drop-in, single command: `ngrok http 8080`. Adds a public HTTPS URL to your local bridge. Authentication via `--basic-auth` or your API keys.
- **WebSocket relay** — the bridge optionally opens an outbound WebSocket to a cloud endpoint; the cloud forwards its REST requests over that connection. (Not yet implemented — the bridge exposes REST directly; pair it with any tunnel.)

All three paths work because the bridge is a plain HTTP server. No special cloud integration code is needed.

## Related Docs

- [CONTRACT.md](CONTRACT.md) — hard design facts, SDK quirk documentation
- [PUSH.md](PUSH.md) — outbound attendance push to CoreOne (optional, disabled by default)
- [SYNC.md](SYNC.md) — two-way user sync with CoreOne (optional)
- [sdk-surface.md](sdk-surface.md) — full inventory of 391 COM SDK methods
- [DEPLOY.md](DEPLOY.md) — detailed Docker deployment guide
- [WINDOWS.md](WINDOWS.md) — Windows native deployment (untested on real hardware)
- [RELEASING.md](RELEASING.md) — release workflow

## Status (2026-12-04)

- Server: Fastify 5.x, TypeScript, vitest (143 tests, 9 suites)
- Worker: C++/Wine, vendor DLLs
- Docker: `linux/amd64` image, builds in CI, runs on macOS/Linux/Windows
- Device: verified on SN EUF7262500190 (MB20, fw Ver 6.60, read/write/templates)
- API: v1, OpenAPI 3.1, RFC 7807 errors, bearer token auth with scope gating
