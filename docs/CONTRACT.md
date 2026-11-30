# ZK Bridge: design contract (locked)

Repo root = this folder (will be renamed `zk-bridge`). Nothing vendor goes in git: `sdk/` is gitignored.

## Goal
REST middleware for eSSL/ZKTeco devices that talk the encrypted pull protocol (firmware ZLM60-NF28VA, port 4370).
Server (Node 20 + TypeScript + Fastify) talks to one **worker process per device**. Worker = small Windows C++ exe
run under Wine inside Docker; it loads the vendor COM SDK `zkemkeeper.ZKEM` and calls any method by name.
Stateless passthrough: no DB, no cursors. Callers do `?since=` filtering and dedupe.

## Hard facts (verified on the real device, 2026-11-30)
- Device `192.168.1.51:4370`, comm key is the STRING `"000000"` (not number 0).
- `SetCommPassword(long)` cannot express that. We replace `ZKEMCrypto.dll` with `worker/proxy.c` (logging proxy).
  When env `ZKPWD` is set, proxy rewrites the CMD 1106 auth payload with `ZKEMSDKUtils_MakeKey(ZKPWD)`. Keep this.
- VBScript could not read ByRef out-params under Wine (`SSR_GetGeneralLogData` returned False). The C++ worker must
  use IDispatch with VT_BYREF variants and read the outs. This is the thing the spike proves.
- Attendance table over raw frames: CMD_DATA_WRRQ(0x5df) table 0x0d01 -> 4-byte size + 40-byte records
  (uid u16, user_id 24s, status u8, ZK-time u32 at offset 27). ZK time = s%60, m, h, d%31+1, mo%12+1, year+2000.
  Used only to cross-check the worker output.
- Device allows effectively one session: ONE worker per device, serialized calls.

## Worker protocol (JSON lines, UTF-8, one object per line, stdin -> worker, stdout <- worker)
Worker logs to stderr only. On start it prints `{"event":"ready","pid":N}`.

Request:
```json
{"id":"1","op":"call","method":"Connect_Net","args":[{"in":"192.168.1.51"},{"in":4370}]}
{"id":"2","op":"call","method":"SSR_GetGeneralLogData","args":[{"in":1},{"out":"bstr"},{"out":"i32"},{"out":"i32"},{"out":"i32"},{"out":"i32"},{"out":"i32"},{"out":"i32"},{"out":"i32"},{"out":"i32"},{"out":"i32"}]}
{"id":"3","op":"ping"}
{"id":"4","op":"shutdown"}
```
- `in`: JSON string | number | bool. Strings -> BSTR, integers -> VT_I4, bool -> VT_BOOL.
- `out`: one of `bstr` `i32` `bool` `f64`. Worker passes a VT_BYREF variant of that type and returns the value.

Response (same `id`):
```json
{"id":"2","ok":true,"ret":true,"out":["1",1,0,0,2026,11,30,18,3,0,0]}
{"id":"2","ok":false,"error":{"code":"COM_ERROR","message":"...","hresult":"0x80020009"}}
```
`out` has one entry per arg; non-out positions are `null`. `ret` = the COM return value (bool/int/string/null).
Error codes: `COM_ERROR`, `UNKNOWN_METHOD`, `BAD_REQUEST`, `NOT_CONNECTED`, `INTERNAL`.

Worker env: `ZKPWD` (comm key string, passed through to the proxy), `ZKB_SDK_DIR` (dir with the SDK DLLs, registered at start).

## Server configuration (all via env; nothing hardcoded; defaults in ONE module `server/src/config.ts`)
| env | default | meaning |
|---|---|---|
| `ZKB_HOST` / `ZKB_PORT` | `0.0.0.0` / `8080` | listen |
| `ZKB_DEVICES_FILE` | `/config/devices.yaml` | device registry |
| `ZKB_API_KEYS` | (required) | JSON `[{"name":"corone","key":"...","scopes":["read","write"]}]`, or `ZKB_API_KEYS_FILE` path |
| `ZKB_WORKER_CMD` | `wine64 /app/worker/zkworker.exe` | argv string used to spawn one worker; tests use a fake |
| `ZKB_SDK_DIR` | `/sdk` | SDK DLLs mount |
| `ZKB_WORKER_IDLE_MS` | `30000` | kill an idle worker (and disconnect) after this |
| `ZKB_QUEUE_MAX` | `50` | per-device pending requests; full -> 503 + `Retry-After` |
| `ZKB_REQUEST_TIMEOUT_MS` | `30000` | per call |
| `ZKB_ALLOW_DESTRUCTIVE` | `false` | enables clear/delete/format class routes |
| `ZKB_LOG_LEVEL` | `info` | pino level |

`devices.yaml`:
```yaml
devices:
  - id: front-door          # url-safe, unique
    host: 192.168.1.51
    port: 4370              # optional, default 4370
    commKeyEnv: ZKB_KEY_FRONT_DOOR   # NAME of env var holding the key string; key never in the file
    timezone: Asia/Kolkata  # IANA; punches have no tz on the wire
    machineNumber: 1        # optional, default 1
```

## REST conventions
- Base `/v1`. JSON only. Errors `application/problem+json` (RFC 9457) with `type,title,status,detail,instance`.
- Auth: `Authorization: Bearer <key>`. Scopes `read` < `write` < `admin`. `admin` also gates the escape hatch
  `POST /v1/devices/{id}/sdk/{method}` (body = same `args` shape as the worker protocol).
- Destructive routes require scope `admin` AND `ZKB_ALLOW_DESTRUCTIVE=true` AND header `X-Confirm: <deviceId>`.
- Collections: cursor pagination `?limit=&cursor=`; attendance supports `?since=<ISO8601>&until=`.
- Timestamps: ISO 8601 with the device's UTC offset from the registry timezone.
- Long/ambiguous operations (restart, poweroff): `202 Accepted`.
- Per-device unavailable -> `502` (device unreachable), `503` + `Retry-After` (queue full), `504` (timeout).
- OpenAPI 3.1 generated from route schemas (zod), served at `/openapi.json`; `/healthz` (no auth), `/readyz`.
- Tests: fake worker (a node script speaking the protocol) for CI; real-device script in `scripts/` is manual.

## Spike result (2026-11-30, real device, read-only): PASSED
`worker/spike.sh` with `ZKPWD=000000`: `Connect_Net`=true, `GetSerialNumber` out=`EUF7262500190`, `ReadGeneralLogData`=true,
then `SSR_GetGeneralLogData` returned 15 punches decoded by the SDK itself (ByRef outs work via IDispatch under Wine),
ending with `ret:false`. First `("2",1,255,2026,11,30,18,3,0,0)`; last `("1",1,255,2026,11,30,20,11,8,0)`.
Loop-end signal = `ret:false`. Notes: the DLLs must sit next to `zkworker.exe` (Windows DLL search); `inOutMode` is 255 on this model.

## Status (2026-11-30)
- Pool: spawns one worker per device, runs `Connect_Net(host, port)` once per spawn, serializes calls, kills the worker on a call timeout, sends `Disconnect` before an idle shutdown.
- Routes live in `server/src/routes/resources.ts` (single source of truth; `docs/ROUTES.md` is generated by `npm run docs:routes`).
- Verified on the real MB20 through the Docker image: status, info, time get/set, users list/get/create/update/delete, attendance (since/until/paging), operation logs.
- NOT verified on hardware: restart, attendance-clear, enable/disable, fingerprint templates, door settings.
- Device quirk: `SSR_GetUserInfo` reads a cache refreshed only by `ReadAllUserID` (the routes call it first).
