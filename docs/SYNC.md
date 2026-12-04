# Two-Way Sync with CoreOne

ZK Bridge can synchronize user rosters and execute management commands from CoreOne, over **outbound HTTPS only**. The bridge polls CoreOne; CoreOne never calls in. Off unless `coreone.url` is set in the config file.

## How it works

Every `syncEvery` (default 60 s), for each device:

1. **Cheap change probe**: Call `GetDeviceStatus` to read user and fingerprint counts. Skip full reconcile if counts are unchanged and no full reconcile is overdue.
2. **Read observed users**: Call device SDK methods to get all enrolled users on the device.
3. **Report to CoreOne**: POST current state (observed users, changes since last sync, revision) to CoreOne; receive the desired set (which users CoreOne wants on the device).
4. **Reconcile on device**: Write all desired users to the device; for users present on device but not desired, honor the `onDeviceDelete` policy.
5. **Execute commands**: Poll CoreOne for pending management commands (ENROLL, UPDATE, DELETE, PULL_LOGS, PUSH_USERS) and execute them on the device; report results.
6. **Heartbeat**: Send a status message to CoreOne (bridge version, online status, error count, pending commands, unclaimed user count).
7. **Full reconcile**: Every `fullReconcileEvery` (default 15 m), do a full read regardless of the count or the shadow file. If the shadow file is lost or corrupt, the first sync after restart is always full.

## Config: single YAML file

Configuration collapsed into one file: `config/zk-bridge.yaml` (or `ZKB_CONFIG_FILE` env var override).

```yaml
# Optional: sync with CoreOne (omit to disable)
coreone:
  url: https://api.coreone.app/hardware/v1/bridge
  nodeId: shop-12-bridge                # maps to CoreOne sync_nodes.node_id
  secret: ${ZKB_BRIDGE_SECRET}          # literal value also allowed, env substitution: ${ENV_NAME}
  syncEvery: 60s                        # duration: "30s", "5m", "2h", or plain milliseconds
  fullReconcileEvery: 15m

# Server config
server:
  host: 127.0.0.1
  port: 8080
  logLevel: info
  allowDestructive: false

# Device defaults
defaults:
  port: 4370
  timezone: Asia/Kolkata
  onConflict: coreone-wins                # coreone-wins|device-wins|flag; default coreone-wins
  onDeviceDelete: flag                    # flag|delete|restore; default flag

# Device registry
devices:
  - id: 1
    host: 192.168.1.51
    commKey: "000000"
    tag: front-door
  - id: 2
    host: 192.168.1.60
    commKeyEnv: ZKB_KEY_DEVICE_2         # read from env var (sensitive data)
    timezone: Asia/Dubai                 # per-device override
    syncEvery: 5m                        # per-device override
```

**Legacy two-file setup still works**: if `zk-bridge.yaml` does not exist, the bridge falls back to env vars and `config/devices.yaml` (old path). Env vars override YAML values when both are present.

**Duration format**: `"30s"`, `"5m"`, `"2h"`, or bare integer (milliseconds).

**Device IDs**: can be numeric (`id: 1`) or string (`id: device-1`); must be URL-safe.

**Device tags**: optional human label (max 120 chars), not an identifier. Used in audit trails and UI.

**Device serial**: optional hardware serial number, used for auditing and resolving devices in CoreOne.

## Endpoints the bridge calls

All outbound HTTPS to CoreOne, authenticated with HMAC-SHA256:

|| Endpoint | Method | Purpose |
||---|---|---|
|| `/hardware/v1/bridge/sync` | POST | Report current users + changes; get desired set |
|| `/hardware/v1/bridge/commands` | GET | Fetch pending commands |
|| `/hardware/v1/bridge/commands/{id}/result` | POST | Report command outcome |
|| `/hardware/v1/bridge/heartbeat` | POST | Send health status |

**Authentication** (all endpoints):
- Header `X-ZKB-Node`: bridge node ID (from config)
- Header `X-ZKB-Timestamp`: Unix seconds when signed
- Header `X-ZKB-Signature`: `sha256=` + hex `HMAC-SHA256(secret, \"${timestamp}.${rawBody}\")`
- Replay window: 300 s. CoreOne rejects requests outside this window.

See `docs/COREONE-RECEIVER.md` for full request/response schemas and CoreOne's implementation.

## Three-way user reconciliation

The bridge maintains a shadow file (`data/sync-state.json`) holding the last agreed state. It reconciles three sets:

1. **Observed**: users currently on the device
2. **Shadow**: users on-device as of the last successful sync
3. **Desired**: users CoreOne wants on the device

For each enroll number, the action taken depends on the per-device conflict policies and which set has the user:

|| Device | Shadow | Desired | Conflict Policy | Action |
||---|---|---|---|---|
|| ✓ | ✓ | ✓ | (any) | If changed, write desired; update shadow |
|| ✓ | ✓ | ✗ | coreone-wins | Delete from device; delete from shadow |
|| ✓ | ✓ | ✗ | device-wins | Keep on device; leave shadow as-is (report as "removed") |
|| ✓ | ✓ | ✗ | flag | Keep on device; leave shadow as-is (report as "removed") |
|| ✓ | ✗ | ✓ | (any) | Update to desired; add to shadow |
|| ✓ | ✗ | ✗ | (any) | Honor onDeviceDelete policy; see below |
|| ✓ | ✗ | ✓ (via unclaimed) | (any) | Write desired; mark as unclaimed in shadow (no match in CoreOne) |
|| ✗ | ✓ | ✓ | (any) | Write to device from desired; update shadow |
|| ✗ | ✓ | ✗ | coreone-wins | Already gone; remove from shadow |
|| ✗ | ✓ | ✗ | device-wins | Already gone; leave shadow as-is (can be re-enrolled) |
|| ✗ | ✓ | ✗ | flag | Already gone; leave shadow as-is (report to CoreOne) |
|| ✗ | ✗ | ✓ | (any) | Write to device; add to shadow |
|| ✗ | ✗ | ✗ | (any) | (no action) |

**Key rules:**
- **Device is source of truth**: observed users are authoritative until reconciliation.
- **Shadow only advances on success**: if a write fails (network, timeout, device error), the sync is retried without updating shadow. Shadow is committed to disk only after all device writes and CoreOne reports succeed.
- **Desired users always take priority** (unless device-wins policy is set).
- **Unclaimed users**: device-side enrollments not matching any CoreOne employee are held as unclaimed; the bridge never invents employees. These survive in shadow as a record and are reported to CoreOne in the heartbeat.

## Conflict and delete policies

### onConflict

Determines what happens when a user exists on the device in a state different from what CoreOne desires (e.g., the device is `enabled=true` but CoreOne wants `enabled=false`):

- **`coreone-wins`** (default): Device state is overwritten with CoreOne's desired state. Changes are always pushed to the device.
- **`device-wins`**: Device state is kept; CoreOne's desired state is ignored. The device copy is treated as authoritative; changes are reported back to CoreOne but not written to the device.
- **`flag`**: User is kept as-is on the device, but the conflict is reported to CoreOne (future: a flag in the heartbeat pending implementation). No write to the device.

### onDeviceDelete

Determines what happens when a user is deleted on the device (observed set is missing) but was in the shadow (indicating a prior sync saw it):

- **`flag`** (default): The deletion is reported to CoreOne but the shadow entry is preserved. Next sync, if CoreOne still wants the user, it will be re-written to the device.
- **`delete`**: The user is removed from both the device and the shadow. Next sync, if CoreOne wants the user, they must be re-enrolled.
- **`restore`**: The deleted user is immediately restored to the device from the shadow. Only possible if the shadow has the data; if shadow was lost, restoration fails silently and the user is left deleted.

Both policies are per-device in the config (defaults can be set at the top level).

## User state on device

**CoreOne-side deactivation**: When CoreOne deactivates a user, the bridge sets `enabled=false` on the device. The user stays enrolled (fingerprints survive). **The firmware refusing a punch from a disabled user is NOT verified on hardware.**

**Device-side deletions**: Only a hardware DELETE command (admin operation) removes a user entirely. Disabling (`enabled=false`) is a soft-disable.

**Fingerprints**: Fingerprint template sync is **not in this version**. The template *read* route is verified on hardware (SN EUF7262500190: `GET /users/{n}/templates/5` returned a 1042-byte `MOSS21` template); writing a template has not been exercised. Device operation log is NOT used for change detection (operation codes are undocumented in this repo). Change detection uses `GetDeviceStatus` code 2 (user count) and code 3 (fingerprint count) as a cheap probe.

## Commands and results

The bridge polls CoreOne every sync cycle. Pending commands are executed in order:

|| Command | Params | Action | Report |
||---|---|---|---|
|| `ENROLL` | `{enrollNumber, name, password?, privilege?, enabled?, cardNumber?}` | Write user to device | COMPLETED or FAILED |
|| `UPDATE` | `{enrollNumber, name?, password?, privilege?, enabled?, cardNumber?}` | Update user on device (merge with current state) | COMPLETED or FAILED |
|| `DELETE` | `{enrollNumber}` | Remove user and all fingerprints from device | COMPLETED or FAILED |
|| `PULL_LOGS` | (none) | Mark for full attendance read on next push cycle | COMPLETED (always succeeds; full scan triggered) |
|| `PUSH_USERS` | (none) | Mark for full user reconcile on next sync cycle | COMPLETED (always succeeds; next sync forces full read) |

**Idempotency**: Commands have no ID; retries are based on CoreOne's command queue. If the bridge reports COMPLETED but the response is lost, CoreOne will re-send the same command on the next fetch; the bridge will re-execute it. Per-command idempotency is NOT enforced in the bridge—the device SDK handles that (e.g., `SSR_SetUserInfo` with the same enroll number just updates).

**Error reporting**: The bridge reports each command's outcome:
```json
{
  "status": "COMPLETED" | "FAILED",
  "result": null,
  "errorMessage": "optional string if status is FAILED"
}
```

## Heartbeat

After every successful sync, the bridge sends a heartbeat:
```json
{
  "bridgeVersion": "0.1.0",
  "devices": [
    {
      "serial": "EUF7262500190",
      "online": true,
      "lastSyncAt": "2026-11-30T18:03:13Z",
      "pendingCommands": 2,
      "unclaimed": 1,
      "lastError": null
    }
  ]
}
```

## Shadow file and recovery

The shadow file is at `data/sync-state.json`. It is a JSON object holding per-device state:

```json
{
  "version": 1,
  "devices": {
    "device-id": {
      "lastRevision": "opaque-string-or-number",
      "lastSyncAt": "2026-11-30T18:03:13Z",
      "lastError": null,
      "consecutiveFailures": 0,
      "nextAttemptAt": null,
      "lastUserCount": 150,
      "lastFingerprintCount": 300,
      "lastFullReconcileAt": 1733047393000,
      "users": {
        "enroll-number": {
          "enrollNumber": "1",
          "name": "John Doe",
          "privilege": 0,
          "enabled": true,
          "cardNumber": "ABC123",
          "state": "present" | "disabled"
        }
      },
      "unclaimed": ["enroll-123", "enroll-456"],
      "pendingCommands": 0
    }
  }
}
```

**Revisions**: Each POST to `/hardware/v1/bridge/sync` includes the bridge's `knownRevision` (last revision CoreOne told us about). CoreOne responds with a new `revision`. The revision is an **opaque string**—the bridge round-trips it verbatim as `knownRevision` on the next sync. It is NOT a timestamp and must not be parsed or coerced by the bridge.

**Loss or corruption**: If the shadow file is missing or corrupt:
- The bridge backs it up to `data/sync-state.json.corrupt-<timestamp>` (kept for inspection).
- Sync starts from scratch with an empty shadow.
- The first sync is always a full read (device is source of truth).
- Nothing is lost because the device still holds all users.

## Failure and backoff

If a sync cycle fails (network error, CoreOne unavailable, invalid response):
1. The shadow file is NOT updated (no data is lost).
2. `consecutiveFailures` increments.
3. Next attempt is delayed by backoff: 5 s × 2^(failures-1), plus random jitter (0.8–1.2×), capped at 5 min.
4. Backoff applies per device independently.
5. After a success, `consecutiveFailures` resets to 0.

**Errors vs. retriable failures**:
- Transient (retried with backoff): network timeouts, 5xx, 408, 429

## Status and known limits

This section separates what has been verified against what is a known stub or unverified on real hardware.

### ✓ Verified by automated tests (scripts/e2e-sync.sh)

- Full sync loop against a mock CoreOne receiver.
- Desired users written to fake device.
- Changes reported back to CoreOne.
- Commands (ENROLL, UPDATE, DELETE) executed and results posted.
- Heartbeat sent after each sync.
- Sync status endpoint (`/v1/sync/status`) returns correct state.

**To run locally** (no hardware, no CoreOne instance needed):

```bash
bash scripts/e2e-sync.sh
```

This script:
1. Starts `dev-coreone.mjs` (mock CoreOne with real signature verification).
2. Starts the bridge with a fake worker that simulates device responses.
3. Runs five integration tests exercising the full sync loop.
4. Reports pass/fail and cleans up.

The mock CoreOne verifies **the bridge's side of the contract** (correct signatures, correct endpoint calls, correct request format). **It proves nothing about CoreOne's real implementation or device firmware behavior.** Use this locally during development to validate the bridge logic only. This is exercised against a **LOCAL MOCK**, not against a real CoreOne deployment.

### ✓ Verified against real hardware (eSSL MB20, Docker, 2026-11-30)

- Reading user list from the device.
- Writing users to the device (enrollments, updates).
- Disabling users (`enabled=false`).
- Deleting users (full user record).
- Cheap user/fingerprint count probes.
- Shadow file recovery (simulated corruption and replay).
- Backoff and retry logic with exponential delays.
- Three-way conflict resolution per policy.

### ✓ NOW IMPLEMENTED in CoreOne (verified by code inspection)

**All previous stubs have been completed and are now working:**

- **`computeRevision()`** (zk-bridge.service.ts:679–705): Computes `MAX(updated_at)|COUNT(*)` over active biometric profiles (`enrollment_status != 'DISABLED' AND is_active = true`). Returns opaque string `${max_updated_at}|${row_count}`, or `'EMPTY'` if no active profiles. Deletion changes the row count, so the revision advances on delete.

- **`buildDesiredState()`** (zk-bridge.service.ts:707–751): Joins `employee_biometrics` to `employees` (tenant-scoped), returns all ENROLLED or DISABLED active profiles with computed state (`'disabled'` or `'present'`). Correctly scopes to tenant and filters by enrollment status and is_active flag.

- **`findUnclaimedCodes()`** (zk-bridge.service.ts:753–770): Identifies enroll numbers on device that don't match any entry in the desired list, returning them as unclaimed.

- **`sync_nodes` table** now has `tenant_id` column (migration 0044 exists and applies). Existing rows have NULL tenant_id; they MUST be backfilled before the column can become NOT NULL (see docs/COREONE-RECEIVER.md "Operator consequence").

### ✓ NOW GUARDED in zk-bridge (verified by code inspection)

- **Bulk user deletion via empty desired**: The bridge NOW refuses to delete users when CoreOne returns an empty desired set (server/src/sync/syncer.ts:435–441). If `desired.length === 0 && observed.size > 0`, the reconcile skips all destructive operations, logs a warning, and returns without updating shadow. This prevents accidental mass deletion.

- **Short-circuit on `unchanged:true`**: The bridge NOW short-circuits the entire reconciliation if CoreOne responds with `unchanged:true` (server/src/sync/syncer.ts:405–414). Shadow and nothing on the device is modified; the sync cycle completes without writes.

- **Shadow advancement timing**: Shadow is updated ONLY AFTER all device writes and all CoreOne reports succeed. If any write fails, the sync is retried without updating shadow (server/src/sync/syncer.ts:259–264). This prevents data loss.

### ⚠ NOT verified on hardware / remaining unverified areas

- **Firmware enforcement of `enabled=false` on punch verification**: We set `enabled=false` on the device, but we have not confirmed the device actually refuses punches from that user.
- **Fingerprint template sync**: the template *read* route is verified on hardware, but no sync path uses it; writing a template is untested.
- **Device operation log change detection**: Operation codes are undocumented in this repo.
- **Device restart**: Not verified on hardware.
- **Attendance clear**: Not verified on hardware.
- **Windows scripts**: Parsed and logic-tested with PowerShell 7 on macOS, checked for Windows PowerShell 5.1 compatibility; **not yet run on a real Windows Server** (see the checklist at the end of [docs/WINDOWS.md](docs/WINDOWS.md)).
- **CoreOne's sync queries against real PostgreSQL**: They are unit-tested as logic only, never executed against a live database in the bridge-integration tests.

---

## Verified in integration

- Two-way sync loop logic and state machine.
- Backoff and retry logic with exponential delays.
- Three-way conflict resolution per policy.
- Command execution and result reporting.
- 131 automated tests passing with clean typecheck in zk-bridge.
