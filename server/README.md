# ZK Bridge Server

Fastify-based REST middleware for eSSL/ZKTeco biometric devices.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `ZKB_HOST` | `0.0.0.0` | Server host |
| `ZKB_PORT` | `8080` | Server port |
| `ZKB_DEVICES_FILE` | `/config/devices.yaml` | Device registry YAML file path |
| `ZKB_API_KEYS` | (required) | JSON array of API keys with scopes, or use `ZKB_API_KEYS_FILE` |
| `ZKB_API_KEYS_FILE` | (optional) | Path to file containing JSON API keys |
| `ZKB_WORKER_CMD` | `wine64 /app/worker/zkworker.exe` | Command to spawn worker process |
| `ZKB_SDK_DIR` | `/sdk` | Path to SDK DLLs directory |
| `ZKB_WORKER_IDLE_MS` | `30000` | Kill idle worker after this many milliseconds |
| `ZKB_QUEUE_MAX` | `50` | Max queued requests per device |
| `ZKB_REQUEST_TIMEOUT_MS` | `30000` | Per-call timeout in milliseconds |
| `ZKB_ALLOW_DESTRUCTIVE` | `false` | Enable destructive operations (Clear, Delete, etc.) |
| `ZKB_LOG_LEVEL` | `info` | Pino log level |

## Scripts

```bash
npm install          # Install dependencies
npm run build        # Compile TypeScript to dist/
npm run typecheck    # Type check only
npm run dev          # Run in development mode with watch
npm start            # Run the built server
npm test             # Run tests with vitest
npm run test:watch   # Run tests in watch mode
```

## Devices Configuration

Create `devices.yaml`:

```yaml
devices:
  - id: front-door
    host: 192.168.1.51
    port: 4370
    commKeyEnv: ZKB_KEY_FRONT_DOOR
    timezone: Asia/Kolkata
    machineNumber: 1
```

Set the communication key via environment variable:

```bash
export ZKB_KEY_FRONT_DOOR="000000"
```

## API Keys Configuration

Export as JSON (can be a file or env var):

```bash
export ZKB_API_KEYS='[
  {"name": "app1", "key": "secret-key-1", "scopes": ["read"]},
  {"name": "app2", "key": "secret-key-2", "scopes": ["write"]},
  {"name": "admin", "key": "admin-key", "scopes": ["admin"]}
]'
```

Or via file:

```bash
export ZKB_API_KEYS_FILE=/etc/zk-bridge/keys.json
```

## Endpoints

### Health Checks (No Auth)

```bash
# Server is running
curl http://localhost:8080/healthz

# Registry loaded
curl http://localhost:8080/readyz

# OpenAPI spec
curl http://localhost:8080/openapi.json
```

### Device List

```bash
curl -H "Authorization: Bearer secret-key-1" \
  http://localhost:8080/v1/devices
```

### Device Details with Reachability

```bash
curl -H "Authorization: Bearer secret-key-1" \
  http://localhost:8080/v1/devices/front-door
```

### Raw SDK Method Call (Admin Only)

```bash
curl -X POST \
  -H "Authorization: Bearer admin-key" \
  -H "Content-Type: application/json" \
  http://localhost:8080/v1/devices/front-door/sdk/GetSerialNumber \
  -d '{"args":[{"out":"bstr"}]}'
```

### Destructive Methods (Requires Flag, Header, Admin)

```bash
# First enable: ZKB_ALLOW_DESTRUCTIVE=true
curl -X POST \
  -H "Authorization: Bearer admin-key" \
  -H "X-Confirm: front-door" \
  -H "Content-Type: application/json" \
  http://localhost:8080/v1/devices/front-door/sdk/Clear \
  -d '{"args":[]}'
```

## Error Responses

All errors use RFC 9457 `application/problem+json` format:

```json
{
  "type": "https://example.com/problems/validation-error",
  "title": "Validation Error",
  "status": 400,
  "detail": "Invalid request",
  "instance": "/v1/devices/unknown/sdk/BadMethod"
}
```

Status codes:
- **400**: Validation error
- **401**: Missing/invalid authentication
- **403**: Insufficient permissions or destructive method denied
- **404**: Device not found
- **502**: Device unreachable
- **503**: Queue full (includes `Retry-After` header)
- **504**: Request timeout

## Extension Points

Device resource routes are registered in `src/routes/index.ts` — a later wave will add specific endpoints like GET `/v1/devices/:id/attendance` there.
