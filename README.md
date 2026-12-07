# ZK Bridge

REST middleware for eSSL/ZKTeco biometric devices — wraps the vendor COM SDK (Wine + Node.js) so any machine can control a device over HTTP. Portable Docker image, single YAML config, 143 tests, full OpenAPI.

→ **[ARCHITECTURE.md](docs/ARCHITECTURE.md)** — system design, cloud connectivity, deployment

## Quick start (Docker)

```bash
# 1. write your bridge.yaml (see bridge.example.yaml for every knob)
# 2. mount it and run
docker compose up -d

# 3. verify
curl localhost:8080/healthz         # → {"status":"ok"}
curl localhost:8080/readyz         # → {"status":"ready"}
curl -H "Authorization: Bearer <key>" localhost:8080/v1/devices
```

To reach the bridge from CoreOne in the cloud, add the tunnel: put `TUNNEL_TOKEN=<token>` in `.env` (Zero Trust → Networks → Tunnels), set the tunnel's public hostname route to `http://zk-bridge:8080`, then `docker compose --profile tunnel up -d`. Windows hosts: `install.ps1 -TunnelToken` ([docs/WINDOWS.md](docs/WINDOWS.md)).

The `bridge.yaml` file is the single source of truth — devices, API keys, worker settings all live there. An annotated example with every field documented: `bridge.example.yaml`.

## REST API

Base `/v1`, bearer-key auth (scopes: `read` < `write` < `admin`), RFC 7807 errors, OpenAPI 3.1 at `/openapi.json`.

[**Full route table → ROUTES.md**](docs/ROUTES.md) (auto-generated, 30+ routes)

Core: `status`, `info`, `time`, `attendance`, `users`, `templates`, `operation-logs`  
Advanced: `doors`, `bells`, `holidays`, `settings`, `sms`, `factory-reset`, `firmware`  
Convenience: `POST /users:import` (CSV bulk upload), `DELETE /attendance?since=...&until=...`  
Admin: `POST /sdk/{method}` (raw SDK escape hatch — 391 COM methods reachable)

Destructive routes are off by default (`allowDestructive: false` in bridge.yaml).

## Configuration

```yaml
# bridge.yaml (minimal)
server:
  host: "0.0.0.0"
  port: 8080
  apiKeys:
    - name: "local"
      key: "at-least-32-character-secret-key-here"
      scopes: [read, write, admin]

defaults:
  port: 4370
  timezone: "Asia/Kolkata"

devices:
  - id: "gf"
    host: "192.168.1.46"
    commKey: "000000"
```

## Develop

```bash
cd server && npm ci && npm test && npm run typecheck   # 143 tests, fake worker, no device needed
docker build -t zk-bridge:dev .                        # Linux/Wine image
bash scripts/e2e-readonly.sh http://localhost:8080 <key> <deviceId>
```

Layout: `server/` (Fastify + TypeScript), `worker/` (C++ COM client + proxy), `docker/`, `docs/`.

## Pushing to a backend

Set `push:` in bridge.yaml and the bridge POSTs new punches (HMAC-signed, batched, resumable). Details: [docs/PUSH.md](docs/PUSH.md).

Two-way user sync with CoreOne: [docs/SYNC.md](docs/SYNC.md).

## Status (2026-12-04)

- Verified on real hardware (SN EUF7262500190, MB20, fw Ver 6.60): status, info, time, users, attendance, operation logs, fingerprint-template read, 243-user bulk upload, update-preserving fingerprint
- Verified read-only templates: `MOSS21` format, 1042 bytes per template
- Not verified on hardware: restart, factory-reset, clear attendance, firmware upload, fingerprint-template write, door settings
- Calls per device are serialized (one SDK session); long operations hold the session
- This project bundles the vendor SDK DLLs; it does not grant any right to them
