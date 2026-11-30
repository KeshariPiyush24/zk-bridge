# Push to CoreOne

ZK Bridge can push punches to your backend instead of waiting to be polled. It makes **outbound HTTPS only**: no inbound port, no tunnel, no firewall change on the machine that hosts the bridge. Off unless `ZKB_PUSH_URL` is set.

## How it works

Every `ZKB_PUSH_INTERVAL_MS` (default 30 s), for each device:

1. Read the device's attendance **count** (one cheap SDK call). Unchanged since last time and no full scan due: stop.
2. Otherwise read the table, keep punches newer than the saved watermark, send them oldest-first in batches of `ZKB_PUSH_BATCH_SIZE`.
3. Advance the watermark **only after the receiver answers 2xx**, and write it to disk before the next batch.

The device is the durable queue. A crash, reboot, internet outage or receiver outage loses nothing: the punches are still on the device and are sent when delivery works again. A full table read is forced every `ZKB_PUSH_FULL_SCAN_MS` (default 10 min) as a safety net.

Delivery is **at-least-once**. After a crash a batch can be sent twice, so the receiver must be idempotent on `eventId`.

## Request

`POST ZKB_PUSH_URL`, `Content-Type: application/json`

```json
{
  "schema": "zk-bridge.attendance.v1",
  "deviceId": "front-door",
  "deviceSerial": "EUF7262500190",
  "sentAt": "2026-11-30T15:30:00.000Z",
  "records": [
    {
      "eventId": "3f2a...32 hex...",
      "enrollNumber": "1",
      "timestamp": "2026-11-30T18:03:13+05:30",
      "verifyMode": 1,
      "inOutMode": 255,
      "workCode": 0
    }
  ]
}
```

- `timestamp` is the device's wall-clock time with the UTC offset of the zone configured for that device in `devices.yaml`.
- `eventId` = first 32 hex chars of `sha256(serial|enrollNumber|timestamp|verifyMode|inOutMode)`. Stable across retries.
- Records are ordered oldest first. A batch never exceeds `ZKB_PUSH_BATCH_SIZE` (max 1000).

Headers:

| Header | Value |
|---|---|
| `X-ZKB-Timestamp` | Unix seconds when the request was signed |
| `X-ZKB-Signature` | `sha256=` + hex `HMAC-SHA256(secret, "<X-ZKB-Timestamp>.<raw request body>")` |

## What the receiver must do

1. Compute the HMAC over the **raw body bytes** (not re-serialised JSON) and compare in constant time. Wrong: 401.
2. Reject if `|now - X-ZKB-Timestamp| > 300` s (replay guard). 401.
3. Be idempotent: a record already stored (same device serial + enroll number + timestamp) is a success, not an error.
4. Answer **2xx only when every record is stored or already known**. Records you deliberately skip (unknown employee, before your go-live date) still count as handled: answer 2xx and say so in the body.
5. Answer non-2xx for anything else. 5xx / 408 / 429 / network errors are retried with backoff 5 s, 10 s, 20 s ... capped at 5 min. Other 4xx are logged as errors (`push rejected by receiver`) and also retried at the capped backoff, because the fix is usually a config change; nothing is ever dropped.

`scripts/dev-receiver.mjs` is a ~40-line executable reference of the checks above.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `ZKB_PUSH_URL` | unset (= push off) | Receiver URL. Must be `https://` (or localhost) |
| `ZKB_PUSH_SECRET` | none | Shared HMAC secret, 16+ chars. Required with the URL |
| `ZKB_PUSH_INTERVAL_MS` | 30000 | Poll period of the device (min 1000) |
| `ZKB_PUSH_BATCH_SIZE` | 200 | Records per request (1-1000) |
| `ZKB_PUSH_STATE_FILE` | `./data/push-state.json` | Watermark per device. Safe to delete: sending restarts from `ZKB_PUSH_INITIAL` |
| `ZKB_PUSH_INITIAL` | `now` | Where a never-seen device starts: `now` (device clock; history is skipped), `all` (whole table), or an ISO 8601 instant with offset |
| `ZKB_PUSH_DEVICES` | all devices | Comma-separated device ids to push |
| `ZKB_PUSH_FULL_SCAN_MS` | 600000 | Force a table read at least this often even if the count is unchanged |
| `ZKB_PUSH_TIMEOUT_MS` | 15000 | Per-request timeout |
| `ZKB_PUSH_ALLOW_INSECURE` | false | Dev only: allow plain `http://` to a non-localhost receiver |

Empty values (`ZKB_PUSH_DEVICES=`) count as unset.

## Monitoring

`GET /v1/push/status` (read scope) returns, per device: `watermark`, `lastAttemptAt`, `lastSuccessAt`, `lastError`, `consecutiveFailures`, `nextAttemptAt`, `recordsPushed`. `lastError` and `consecutiveFailures` rising means CoreOne is not receiving; the secret is never shown.

## Limits worth knowing

- **Backfilling a long outage is fine** (the device keeps the punches) but the device's own table is finite (50 000 on the MB20). If it fills and wraps before the bridge delivers, the oldest punches are gone.
- **Late-arriving old punches** (a device whose clock was set backwards) are older than the watermark and will not be pushed. Fix the device clock; to re-send a range, delete the state file and set `ZKB_PUSH_INITIAL` to the start of the range (the receiver dedupes).
- **Two punches by the same person, same second, same mode** are one event (the device records seconds).
- Reading the table holds that device's SDK session, so a REST call to the same device can wait a moment during a scan (calls are serialized per device).
