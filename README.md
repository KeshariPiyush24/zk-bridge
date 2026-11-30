# ZK Bridge

REST middleware for eSSL/ZKTeco biometric devices (firmware ZLM60-NF28VA, port 4370).

## What It Does

Stateless passthrough REST API to encrypted eSSL/ZKTeco devices. The device talks the proprietary pull protocol; this middleware handles:
- COM SDK binding via Wine under Docker
- Encrypted auth (via proxy DLL rewriting)
- Worker process pooling (one per device, serialized calls)
- JSON request/response protocol with the C++ worker
- REST routes for attendance log, device status, etc.

## Why

The vendor's COM SDK (`zkemkeeper.ZKEM`) requires Windows or Wine. Direct device communication uses encryption that varies by device; the proxy DLL intercepts and rewrites auth. This keeps state off the host and lets you scale with Docker.

## Honest Note

**You must provide the vendor SDK DLLs.** ZKTeco's SDK is proprietary and licensed. We never redistribute it. Mount it read-only; your licensing is your responsibility.

Device must be reachable on its LAN (TCP 4370). Cloud hosting (e.g., Railway) needs a tunnel/VPN to the device network; direct internet routing will not work.

## Quick Start

```bash
# 1. Place vendor DLLs in ./sdk/
mkdir -p sdk
# ... copy zkemkeeper.dll and related DLLs ...

# 2. Create config
cp config/devices.example.yaml config/devices.yaml
# Edit with your device IP, timezone, comm key

# 3. Set environment
cp .env.example .env
# Edit: set API key(s), device comm key, port, etc.

# 4. Run
docker-compose up --build

# 5. Test
curl http://localhost:8080/healthz
./scripts/e2e-readonly.sh http://localhost:8080 '<your-admin-key>' front-door
```

See **docs/DEPLOY.md** for detailed setup and troubleshooting.

## Project Layout

```
.
├── Dockerfile           # Multi-stage: worker-build, server-build, final
├── docker-compose.yml   # Service, volumes, env_file
├── docker/
│   └── entrypoint.sh   # SDK staging, Wine init, server start
├── worker/
│   ├── zkworker.cpp    # C++ COM caller (IDispatch + VT_BYREF)
│   ├── zkworker.exe    # Built by build.sh / the Dockerfile (gitignored)
│   ├── proxy.c         # DLL proxy to rewrite auth (CommKey)
│   ├── json.hpp        # nlohmann/json header
│   └── Dockerfile.winebox  # Dev build env (not in prod image)
├── server/
│   ├── src/
│   │   ├── config.ts   # Env parsing (locked)
│   │   ├── index.ts    # Fastify server
│   │   ├── worker.ts   # Worker pool + JSON protocol
│   │   └── routes/     # /v1/* endpoints
│   ├── package.json    # Node deps
│   └── tsconfig.json
├── config/
│   └── devices.example.yaml  # Device registry template
├── docs/
│   ├── CONTRACT.md     # Design constraints (locked)
│   └── DEPLOY.md       # Deployment guide
├── scripts/
│   └── e2e-readonly.sh # Read-only integration test
├── .env.example        # Env template
├── .dockerignore       # Build context exclusions
└── .github/workflows/ci.yml  # CI: server tests, Docker build
```

## Configuration

**Environment variables** (all defaults in `server/src/config.ts`):
- `ZKB_HOST`, `ZKB_PORT` – Server listen
- `ZKB_DEVICES_FILE` – Device registry (YAML)
- `ZKB_API_KEYS` – JSON array of `{name, key, scopes}` or file path
- `ZKB_WORKER_CMD` – Worker exe command
- `ZKB_SDK_DIR` – SDK mount path (read-only)
- `ZKB_ALLOW_DESTRUCTIVE` – Gates clear/delete/format (default false)

**devices.yaml**:
```yaml
devices:
  - id: front-door
    host: 192.168.1.51
    port: 4370
    commKeyEnv: ZKB_KEY_FRONT_DOOR  # Env var holding the key string
    timezone: Asia/Kolkata
    machineNumber: 1
```

Device comm keys are **environment variables only**, never in YAML or git.

## REST API

**Base**: `/v1`

Authentication: `Authorization: Bearer <api-key>` (all routes except `/healthz`).

| Route | Method | Auth | Purpose |
|-------|--------|------|---------|
| `/healthz` | GET | none | Server alive |
| `/readyz` | GET | read | Registry loaded |
| `/devices` | GET | read | List devices |
| `/devices/{id}` | GET | read | Device status + reachability |
| `/devices/{id}/attendance` | GET | read | Punches (cursor pagination, `?since=`/`?until=`) |
| `/devices/{id}/sdk/{method}` | POST | admin | Escape hatch: raw COM call (read-only methods only) |
| `/openapi.json` | GET | none | API schema |

Errors: RFC 9457 `application/problem+json` with `type`, `title`, `status`, `detail`, `instance`.

## Security

1. **Vendor SDK**: Read-only mount; never commit to git or redistribute.
2. **API Keys**: Keep secret; use env vars, not `docker-compose.yml`.
3. **TLS**: This image has no TLS. Put a reverse proxy (nginx, Traefik) in front if exposed.
4. **Destructive Routes**: Require `ZKB_ALLOW_DESTRUCTIVE=true`, `admin` scope, and `X-Confirm: <device-id>` header.
5. **SDK Methods**: Escape hatch allows read-only methods only (Connect, Disconnect, GetSerialNumber, GetDeviceTime, ReadGeneralLogData, SSR_GetGeneralLogData, GetFirmwareVersion, GetProductCode).

## Docker & Deployment

**Build** (3 stages):
1. **worker-build**: mingw-w64, compiles zkworker.exe + proxy DLL
2. **server-build**: Node 20, builds TypeScript
3. **final**: ubuntu 22.04 + wine64 + node 20, non-root user, tini, healthcheck

**Local build** (if APT mirror is blocked):
```bash
docker build --build-arg APT_MIRROR=http://mirrors.edge.kernel.org/ubuntu -t zk-bridge:dev .
```

**Docker Compose**:
- Mounts `./sdk:ro` (vendor DLLs)
- Mounts `./config:ro` (device registry)
- Persistent volumes for Wine prefix + staging
- Port 8080 (configurable via `ZKB_PORT`)

**Cloud hosting** (Railway, Heroku, etc.):
- Requires amd64 platform (ARM not supported by Wine 6.0)
- SDK volume mount (not portable across hosts; use Railway volumes or mount sidecar)
- Device reachability: needs VPN/tunnel to device LAN (no direct internet route)

See **docs/DEPLOY.md** for Railway-specific notes and troubleshooting.

## Known Limits

- **One session per device**: Worker processes serialize calls per device.
- **Stateless**: No cursors stored; callers manage pagination.
- **Wine 6.0**: Not all advanced COM features; COM objects from other libraries may not work.
- **Apple Silicon**: Emulated amd64 (slower).

## Testing

**Server**: `npm test` (fake worker, CI only)

**E2E (read-only, real device)**:
```bash
docker-compose up
./scripts/e2e-readonly.sh http://localhost:8080 '<admin-key>' front-door
# Expected: serial number, punch count
```

## License & Attribution

Repo code: standard open-source (see LICENSE if present).

**Vendor SDK**: Not included. You must license separately from ZKTeco. We never redistribute it.

## References

- **docs/CONTRACT.md** – Design constraints & hard facts (locked)
- **docs/DEPLOY.md** – Deployment, troubleshooting, Railway notes
- **server/README.md** – API endpoints & server internals
- **.env.example** – Full list of env vars
- **scripts/e2e-readonly.sh** – Read-only integration check against a real device
