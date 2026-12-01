# Routes

Generated from `server/src/routes/resources.ts` by `npm run docs:routes`. Do not edit by hand.
All paths are under `/v1`. Scope = minimum API-key scope. Destructive routes also need `ZKB_ALLOW_DESTRUCTIVE=true` and header `X-Confirm: <deviceId>`.

| Method | Path | Scope | Destructive | Notes |
|---|---|---|---|---|
| GET | `/devices/{id}/status` | read |  | Counts and capacities (user, fingerprint, operation-log, attendance) |
| GET | `/devices/{id}/info` | read |  | Serial number, firmware, platform, MAC, SDK version |
| GET | `/devices/{id}/time` | read |  | Device clock as ISO 8601 with the device's UTC offset |
| PUT | `/devices/{id}/time` | write |  | Set the device clock (default: now) |
| PUT | `/devices/{id}/enabled` | admin |  | Enable or disable the device keypad/sensor |
| POST | `/devices/{id}/restart` | admin | yes | Restart the device (202; the worker session is lost) |
| GET | `/devices/{id}/attendance` | read |  | Attendance punches, oldest first. Filtering is applied after reading the whole table. |
| DELETE | `/devices/{id}/attendance` | admin | yes | Erase ALL attendance records on the device (irreversible) |
| GET | `/devices/{id}/users` | read |  | Enrolled users (passwords never returned) |
| GET | `/devices/{id}/users/{enrollNumber}` | read |  | One user (404 if absent) |
| POST | `/devices/{id}/users` | write |  | Create a user (409 if the enroll number exists) |
| PUT | `/devices/{id}/users/{enrollNumber}` | write |  | Update a user; omitted fields keep their current value |
| DELETE | `/devices/{id}/users/{enrollNumber}` | admin | yes | Delete the user and all of their fingerprints/card/password |
| GET | `/devices/{id}/users/{enrollNumber}/templates/{fingerIndex}` | read |  | Fingerprint template as base64 text (experimental: not yet verified on hardware) **(experimental)** |
| PUT | `/devices/{id}/users/{enrollNumber}/templates/{fingerIndex}` | write |  | Write a fingerprint template (experimental: not yet verified on hardware) **(experimental)** |
| GET | `/devices/{id}/operation-logs` | read |  | Device operation (admin) log, oldest first |

Also: `GET /healthz`, `GET /readyz`, `GET /openapi.json`, `GET /v1/devices`, `GET /v1/devices/{id}`, `GET /v1/push/status` (see PUSH.md), `GET /v1/sync/status` (see SYNC.md, read scope), and the admin escape hatch `POST /v1/devices/{id}/sdk/{method}`.
