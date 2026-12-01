# ZK Bridge Deployment Guide

## Overview
ZK Bridge is a Docker-based REST middleware for eSSL/ZKTeco devices (firmware ZLM60-NF28VA). It runs a Node server + Wine + a C++ worker to handle encrypted device communication via the stateless pull protocol.

## Prerequisites
1. **Docker & Docker Compose** installed on your host
2. **Device reachability**: The Docker host (or network tunnel) must reach the device TCP 4370

The vendor SDK (ZKTeco licensed DLLs: zkemkeeper.dll, related libraries) is bundled with the image.

## Quick Start

### 1. Configuration (SDK is bundled)
The vendor SDK is bundled in the image. If you have a custom/newer SDK, mount it at `/sdk`:
```bash
# Optional: prepare a custom SDK folder
mkdir -p custom-sdk
# Copy zkemkeeper.dll and related DLLs to ./custom-sdk
```
Then update `docker-compose.yml` volumes to point to your custom folder.

### 2. Configure the Device
```bash
# Copy and edit config
cp config/zk-bridge.example.yaml config/zk-bridge.yaml
# Edit with your device host, port, timezone, comm key env var name, and optional coreone sync settings
```

### 3. Set Environment Variables
```bash
# Copy and edit
cp .env.example .env

# In .env:
# - Set ZKB_API_KEYS to a JSON array with your API key(s)
# - Set ZKB_KEY_FRONT_DOOR to your device comm key (string, e.g. "000000")
# - Adjust ZKB_PORT if needed (default 8080)
```

### 4. Build & Run
```bash
# On x86_64 / Docker with native support:
docker-compose up --build

# On Apple Silicon (M1/M2/M3) or ARM:
# Docker Desktop emulates amd64, so builds and runs with no flags needed.
# If you need explicit platform:
# docker-compose -f docker-compose.yml up --build
```

### 5. Verify Health
```bash
curl http://localhost:8080/healthz
# Should return 200 OK
```

## Docker Build Details

The build is a 3-stage Docker multi-stage:

1. **worker-build** (ubuntu 22.04 + mingw-w64)
   - Compiles `zkworker.exe` (C++17, static linked)
   - Builds proxy DLL (`ZKEMCrypto.proxy.dll`) to intercept auth

2. **server-build** (node:20-bookworm-slim)
   - Runs `npm ci && npm run build` to produce `dist/`

3. **final** (ubuntu 22.04 + wine64 + node 20)
   - Copies worker binaries and server
   - Non-root user `zkb`
   - Entrypoint: initializes Wine, stages SDK, runs Node server

### Local Build with Mirror (Ubuntu/Debian only)
If `archive.ubuntu.com` is blocked on your machine (e.g., some corporate networks), pass the `APT_MIRROR` build arg:

```bash
docker build --build-arg APT_MIRROR=http://mirrors.edge.kernel.org/ubuntu -t zk-bridge:dev .
```

Or with Compose:
```bash
docker-compose build --build-arg APT_MIRROR=http://mirrors.edge.kernel.org/ubuntu
```

## Runtime Configuration

All configuration is via environment variables and mounted files. See `.env.example` for the full list.

| Variable | Default | Purpose |
|----------|---------|---------|
| `ZKB_HOST` | `0.0.0.0` | Server listen address |
| `ZKB_PORT` | `8080` | Server listen port |
| `ZKB_DEVICES_FILE` | `/config/devices.yaml` | Device registry |
| `ZKB_API_KEYS` | (required) | JSON array of `{name, key, scopes}` |
| `ZKB_WORKER_CMD` | `wine64 /opt/sdk/zkworker.exe` | Worker exe path |
| `ZKB_SDK_DIR` | `/sdk` | Mounted SDK volume (read-only) |
| `ZKB_WORKER_IDLE_MS` | `30000` | Kill idle worker after (ms) |
| `ZKB_REQUEST_TIMEOUT_MS` | `30000` | Per-call timeout (ms) |
| `ZKB_ALLOW_DESTRUCTIVE` | `false` | Enable clear/delete/format routes |

## REST API

**Base**: `/v1`

### Authentication
All endpoints (except `/healthz`) require:
```
Authorization: Bearer <api-key>
```

Where `<api-key>` matches one of the keys in `ZKB_API_KEYS`.

### Escape Hatch (Admin Only)
```
POST /v1/devices/{id}/sdk/{method}
Content-Type: application/json
Authorization: Bearer <admin-api-key>

Body: [{"in":"..."},{"out":"bstr"},...]
Response: {"ok":true,"ret":...,"out":[...]}
```

This allows low-level calls to any COM method. Used for troubleshooting and read-only integration tests.

### Standard Routes
- `GET /v1/devices/{id}` – Device status
- `GET /v1/devices/{id}/attendance?since=...&until=...&limit=&cursor=` – Attendance log
- `GET /healthz` – No auth required
- `GET /readyz` – Readiness check
- `GET /openapi.json` – API schema

## Volumes

| Path | Mode | Purpose |
|------|------|---------|
| `./sdk` | `:ro` | Vendor SDK DLLs (read-only) |
| `./config` | `:ro` | Device registry |
| `zkb-wine` | persistent | Wine prefix cache |
| `zkb-opt-sdk` | persistent | Writable staging of SDK |

## Network Requirements

- **Device LAN**: The Docker container must reach the device on `<host>:<port>` (default 192.168.1.51:4370)
- **Cloud hosting** (e.g., Railway): Requires a VPN/tunnel to the device LAN; direct internet routing will not work

## Security Notes

1. **SDK License**: The vendor DLLs are proprietary. The bundled SDK is included with eSSL's permission. If using a custom SDK, mount it read-only; never commit to git.
2. **API Keys**: Keep keys secret; use `ZKB_API_KEYS_FILE` to load from a file outside `.env`.
3. **TLS**: This image has no TLS; place it behind a reverse proxy (nginx, Traefik, etc.) if exposed to untrusted networks.
4. **Destructive Operations**: Clear/delete routes require both `ZKB_ALLOW_DESTRUCTIVE=true` AND the `admin` scope AND the `X-Confirm: <device-id>` header.

## Known Limits

- **One session per device**: Worker processes are serialized; concurrent calls queue up.
- **Stateless**: No cursors stored; callers manage `?since=` pagination.
- **Windows-only SDK**: Runs under Wine; some advanced COM features may not work.
- **Apple Silicon**: Emulated amd64 (via Docker Desktop); slower than native x86_64.

## Troubleshooting

### "SDK not found" error
The SDK is bundled; this error should not occur unless the image was built incorrectly. If using a custom SDK override, ensure it exists at the mounted path.

### Worker crashes or timeouts
1. Check `docker logs zk-bridge` for Wine or worker stderr
2. Verify device is reachable: `docker exec zk-bridge ping 192.168.1.51` (or your device IP)
3. Confirm comm key matches the device setting
4. Increase `ZKB_REQUEST_TIMEOUT_MS` if device is slow

### "Retry-After" (503)
Queue is full. Reduce concurrent requests or increase `ZKB_QUEUE_MAX`.

## End-to-End Test

Use the read-only e2e script:
```bash
# Generate a test API key with admin scope
# Start the container
docker-compose up

# In another terminal:
./scripts/e2e-readonly.sh http://localhost:8080 '<your-admin-key>' front-door
```

Expected output: Device serial number, punch count, timestamps.

## References

- **CONTRACT.md**: Design constraints and hard facts (locked)
- **server/README.md**: API & server internals
- **.env.example**: All environment variables
- **scripts/e2e-readonly.sh**: Read-only integration check against a real device
