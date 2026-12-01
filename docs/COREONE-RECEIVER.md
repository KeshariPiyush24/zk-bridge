# CoreOne ZK Bridge Receiver Endpoint

**Payload contract:** POST JSON `{"schema":"zk-bridge.attendance.v1","deviceId":"front-door","deviceSerial":"EUF7262500190","sentAt":"2026-11-30T21:00:00+05:30","records":[...]}` with HMAC-SHA256 signature and timestamp header.


**Delivery model and HTTP status codes:** At-least-once delivery. The bridge treats responses as follows:
- **2xx (200)**: All records accepted (or already known, or deliberately dropped per policy). Watermark advances.
- **400**: Schema validation failure (invalid payload format). Bridge logs as error but still retries at capped backoff (not dropped).
- **404**: Device not found (unknown serial or wrong tenant). Bridge logs as error but still retries at capped backoff (not dropped).
- **5xx / 408 / 429**: Transient errors. Bridge retries immediately with exponential backoff.
- **Other 4xx**: Permanent errors (but still retried per bridge's policy). Bridge logs as error.

**For receivers implementing this contract:** Answer 2xx for all successfully processed records or expected drops (unknown employee, before go-live date, duplicate). Drop individual malformed records within a batch, but answer 2xx overall (not 4xx). Reserve 4xx for auth/schema/device-not-found errors; use 2xx for data-driven drops.

---

## READ FIRST: corrections after review

The sections below were drafted by a research pass and then checked against the CoreOne source. Three conclusions in the draft were wrong; this section overrides them.

### 1. The planner is NOT idempotent per punch, so the receiver needs its own ledger

`planBiometricPunch` (`apps/api/src/modules/attendance/biometric-punch.util.ts:17`) works on two daily slots, one `CHECK_IN` and one `CHECK_OUT`:

- the first punch of a day becomes `CHECK_IN`;
- every later punch is recorded as `CHECK_OUT` (the latest scan wins);
- a punch is dropped as `DUPLICATE_SCAN` only if it is within `duplicateScanMinutes` of one of the four slot timestamps (today's and yesterday's check-in/check-out).

Worked example. Day state: `CHECK_IN 09:00`, `CHECK_OUT 18:00`. The bridge re-sends an older batch `[09:00, 13:00]` after a lost response:

- `09:00` is within the window of the check-in, so it is dropped.
- `13:00` is far from both slots and later than the check-in, so it is **recorded as `CHECK_OUT 13:00`, replacing 18:00**. The day now shows a 13:00 checkout until some later punch repairs it.

ZK Bridge's delivery is at-least-once, so this replay is possible (receiver commits, response is lost, bridge retries). The ADMS path has the same exposure, but the bridge gives us a stable `eventId`, so we can do better.

**Required: an ingestion ledger.** A small table, one row per accepted event:

```sql
CREATE TABLE zk_bridge_events (
  tenant_id   uuid        NOT NULL,
  device_id   uuid        NOT NULL,   -- CoreOne devices.id resolved from deviceSerial
  event_id    char(32)    NOT NULL,   -- from the payload
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, device_id, event_id)
);
```

Per request, after authentication and device resolution:

1. Sort `records` by `timestamp` ascending (the bridge already sends them this way).
2. `INSERT ... ON CONFLICT DO NOTHING RETURNING event_id` for all records. Only the returned (new) ones go on.
3. Call `recordBiometricPunches` with the new records only.
4. If step 3 throws, delete the ledger rows inserted in step 2 and return 5xx, so the retry processes them again. (A domain-level drop such as `UNKNOWN_EMPLOYEE` or `DUPLICATE_SCAN` is not an error: keep the row and answer 2xx, exactly as the ADMS path does.)

This needs one migration (a new table, nothing altered or dropped).

### 2. The duplicate window is not "same type, same day"

The draft says duplicates are scans within N minutes of "the previous accepted scan (same type, same employee, same day)". The real rule is the one above: within N minutes of **any** of the four known slot timestamps (current and previous day, in and out).

### 3. Where the shared secret lives

The draft recommends `devices.config.zkbSecret`. That JSON is returned by the device admin APIs and shown on the Hardware page. Unless it is redacted in every serializer, audit log and export, it leaks. With a single tenant today, prefer an environment variable (for example `ZK_BRIDGE_PUSH_SECRET` on Railway). Use a per-device secret only together with explicit redaction.

### Also confirmed against the source

- `recordBiometricPunches(tenantId, { deviceId, notBeforeDay, duplicateWindowMinutes, punches: [{ employeeNumber: number, localTimestamp: string }] })` (`attendance-domain.service.ts:298`). `localTimestamp` is parsed in the **tenant** timezone (`normalizeDateTime(..., { zone: tenantTimezone })`, line 318), so convert the bridge's offset timestamp to tenant-zone wall time before passing it.
- `employeeNumber` must be numeric (`parseEmployeeNumber`); non-numeric enroll numbers are unmatchable and counted as `NON_NUMERIC_USER_ID`, as in the ADMS path (`adms.service.ts:75-99`).
- Scans more than 15 minutes in the future are dropped as `FUTURE_TIME` (`attendance-domain.service.ts:67`), so keep the Dell's and the device's clocks right.

The bridge posts to `POST /hardware/v1/bridge/sync` with a JSON body:

```json
{
  "schema": "zk-bridge.sync.v1",
  "device": {
    "serial": "EUF7262500190",
    "tag": "front-door",
    "localId": "device-1",
    "firmware": "unknown"
  },
  "knownRevision": 42,
  "users": [
    {
      "enrollNumber": "1",
      "name": "John Doe",
      "privilege": 0,
      "enabled": true,
      "cardNumber": "ABC123"
    }
  ],
  "changes": [
    {
      "enrollNumber": "1",
      "type": "added",
      "user": {
        "enrollNumber": "1",
        "name": "John Doe",
        "privilege": 0,
        "enabled": true,
        "cardNumber": "ABC123"
      }
    },
    {
      "enrollNumber": "2",
      "type": "removed"
    }
  ]
}
```

**Field definitions:**
- `schema`: Literal `"zk-bridge.sync.v1"` for version tracking.
- `device.serial`: Hardware serial number (the lookup key to resolve to `devices.id` in CoreOne).
- `device.tag`: Human-readable label (for audit/UI).
- `device.localId`: Bridge-local device ID (the bridge's internal identifier).
- `device.firmware`: Firmware version (currently set to `"unknown"`; to be populated in future).
- `knownRevision`: The revision number from CoreOne's last response (or `null` on first sync after shadow loss). CoreOne increments this to track sync state changes.
- `users`: Array of all currently enrolled users on the device (complete current state, not delta).
- `users[i].enrollNumber`: The user's enroll number (string, max 20 chars, often numeric).
- `users[i].name`: The user's name (string, max 255 chars).
- `users[i].privilege`: Privilege level (integer, typically 0–3).
- `users[i].enabled`: Whether the user is active (`true`) or disabled (`false`).
- `users[i].cardNumber`: Optional card/badge number associated with the user.
- `changes`: Array of detected changes since last sync.
- `changes[i].type`: One of `"added"` (new on device), `"updated"` (changed on device), `"removed"` (deleted on device).
- `changes[i].user`: Full user record (included only if `type` is `"added"` or `"updated"`; omitted for `"removed"`).

**Response (POST /hardware/v1/bridge/sync):**

```json
{
  "unchanged": false,
  "revision": 43,
  "desired": [
    {
      "enrollNumber": "1",
      "name": "John Doe",
      "privilege": 0,
      "enabled": true,
      "cardNumber": "ABC123",
      "state": "present"
    }
  ],
  "unclaimed": ["enroll-123", "enroll-456"]
}
```

**Response field definitions:**
- `unchanged`: If `true`, the desired set has not changed and the bridge should skip writing to the device (optimization).
- `revision`: The new revision number for the bridge to store and report in the next sync.
- `desired`: Array of users CoreOne wants on the device (after reconciliation with employees and policies).
- `desired[i].state`: Either `"present"` (user should be enabled) or `"disabled"` (user should be disabled on device; `enabled=false`).
- `unclaimed`: Array of enroll numbers that are on the device but do not match any CoreOne employee. The bridge marks these in its shadow as unclaimed and reports the count in the heartbeat.

### How ADMS identifies device and tenant (serial_number lookup, soft-delete)

**Reference:** `apps/api/src/modules/biometrics/adms.service.ts:23–69` (recordHeartbeat)

The ADMS service receives a serial number from the device handshake and performs a super-client database query to locate the device:

```sql
SELECT id, tenant_id AS "tenantId", config, created_at AS "createdAt", deleted_at AS "deletedAt"
  FROM devices WHERE serial_number = $1 LIMIT 1
```

**Soft-delete handling (adms.service.ts:49–53):**
- If `device.deletedAt` is not null, the device is soft-deleted; return `null` and log a warning: *"ADMS device is soft-deleted (deleted ${date}); requests will not be served. Restore it on the Hardware page or undelete it in the database."*
- Never serve requests to soft-deleted devices.

**Device identification:**
- `serial_number` is the unique lookup key across all tenants (assertSerialAvailable enforces uniqueness: apps/api/src/modules/biometrics/biometrics.service.ts:72–89).
- `tenant_id` is retrieved from the row; it identifies which tenant owns the device.
- `config` (JSON) stores per-device settings like `attendanceFrom` (day before which scans are ignored).

**To reuse for the bridge:**
1. Normalize the deviceSerial from the payload (trim, validate alphanumeric + underscore/hyphen, max 100 chars); see `normalizeDeviceSerial` (adms.util.ts:22–28).
2. Query `SELECT id, tenant_id, config, created_at, deleted_at FROM devices WHERE serial_number = $1 LIMIT 1` using a super-client.
3. If not found, return 404: *"Device not registered."* (device must exist on the Hardware page).
4. If `deleted_at IS NOT NULL`, return 2xx with dropped count and log warning (treat as silent drop, not error).
5. Use `tenant_id` to scope all downstream operations.

---

## 2. recordBiometricPunches Input Shape and Field Mapping

### Expected input shape

**Reference:** `apps/api/src/modules/attendance/attendance-domain.service.ts:298–306`

```typescript
recordBiometricPunches(tenantId: string, input: {
  deviceId: string;
  notBeforeDay: string | null;  // Attendance day (tenant timezone) before which scans are ignored (YYYY-MM-DD)
  duplicateWindowMinutes: number;
  punches: Array<{ employeeNumber: number; localTimestamp: string }>
})
```

**What each field does:**
- `deviceId`: Database ID of the device (UUID); used for audit/metadata.
- `notBeforeDay`: If set, any punch with `todayKey < notBeforeDay` is counted as `BEFORE_GO_LIVE` and dropped. Defaults to device creation date (attendance-domain.service.ts:88, via `toAttendanceDay(device.createdAt, timezone)`). Loaded from `device.config.attendanceFrom`.
- `duplicateWindowMinutes`: scans within N minutes of any known check-in/check-out slot timestamp (today or yesterday) are dropped as `DUPLICATE_SCAN`. See "READ FIRST".
- `punches`: Array of employee punches; each maps to an employee via `employeeNumber` (CoreOne employee ID).

### Timezone handling and timestamp conversion

**Reference:** `apps/api/src/modules/attendance/attendance-domain.service.ts:308–318`

The service:
1. **Receives `localTimestamp`** in the format `YYYY-MM-DD HH:mm:ss` (device-local wall time, no timezone info).
2. **Converts to ISO with timezone** using `normalizeDateTime(punch.localTimestamp.replace(' ', 'T'), { zone: tenantTimezone })`, which parses the wall-clock time in the tenant's timezone and returns an ISO-8601 string with offset (e.g., `2026-11-30T18:03:13+05:30`).
3. **Creates a Date object** from the ISO string and validates it against clock skew tolerance and future-time checks.

**ZK Bridge payload timestamp conversion:**
- **Input:** ISO-8601 with offset (e.g., `"2026-11-30T18:03:13+05:30"` from ZK Bridge).
- **Convert to device-local wall time:**
  1. Parse the ISO timestamp with offset.
  2. Get the tenant's timezone (e.g., `"Asia/Kolkata"` or UTC offset string).
  3. Convert the parsed timestamp to that timezone.
  4. Format as `YYYY-MM-DD HH:mm:ss` (drop offset).
  
**Example (Node.js with date-fns or similar):**
```typescript
import { formatInTimeZone } from 'date-fns-tz';

const isoWithOffset = "2026-11-30T18:03:13+05:30";
const tenantTz = "Asia/Kolkata"; // or UTC offset string from tenant settings
const localTimestamp = formatInTimeZone(
  new Date(isoWithOffset),
  tenantTz,
  'yyyy-MM-dd HH:mm:ss'
); // "2026-11-30 18:03:13"
```

This produces the exact format `recordBiometricPunches` expects.

### Field-by-field mapping table

| ZK Bridge Payload Field | CoreOne Input Field | Type | Conversion |
|---|---|---|---|
| `records[i].enrollNumber` | `punches[i].employeeNumber` | `number` | Parse as integer (must be numeric; non-numeric are dropped by adms.util.parseEmployeeNumber and counted as dropped). |
| `records[i].timestamp` | `punches[i].localTimestamp` | `string` (ISO 8601 w/ offset) → `string` (device-local wall time) | Parse ISO with offset, convert to tenant timezone, format as `YYYY-MM-DD HH:mm:ss`. |
| `deviceSerial` (from path/query) | Device lookup → `deviceId` | `string` → `UUID` | Look up device by serial, extract `id`. |
| Device `config.attendanceFrom` | `notBeforeDay` | `string \| null` (YYYY-MM-DD) | Extracted from device row; pass to recordBiometricPunches. |
| Device `config.duplicateScanMinutes` | `duplicateWindowMinutes` | `number` (0–30) | Extracted from device row (defaults to 2 if unset); pass to recordBiometricPunches. |

### What recordBiometricPunches does and what it returns/drops

**Reference:** `apps/api/src/modules/attendance/attendance-domain.service.ts:298–384`

**Process (high-level):**
1. For each punch, parse the wall-clock time + tenant timezone → ISO timestamp.
2. Validate timestamp is not in the future (within 10s skew tolerance: BIOMETRIC_CLOCK_SKEW_TOLERANCE_MS).
3. Check if the punch is before `notBeforeDay`; if so, drop as `BEFORE_GO_LIVE`.
4. Look up the employee by `employeeNumber`; if not found or inactive, drop as `UNKNOWN_EMPLOYEE`.
5. For the employee, check if a punch of the same type (CHECK_IN or CHECK_OUT, inferred from day state) exists within the duplicate window; if so, drop as `DUPLICATE`.
6. Mark the punch as an attendance event with method `BIOMETRIC`.
7. Return counts: `{ RECORDED: N, BEFORE_GO_LIVE: N, UNKNOWN_EMPLOYEE: N, DUPLICATE: N, INVALID_TIME: N, FUTURE_TIME: N, REJECTED_*: N, ... }`.

**Drops (not errors):**
- `INVALID_TIME`: Timestamp could not be parsed or normalized.
- `FUTURE_TIME`: Timestamp is more than ~10 seconds in the future.
- `BEFORE_GO_LIVE`: Day key < `notBeforeDay`.
- `UNKNOWN_EMPLOYEE`: No active employee with that ID.
- `DUPLICATE`: Punch within the dedup window of the last accepted punch for this employee/type/day.
- `REJECTED_*`: HTTP exception status (e.g., `REJECTED_409` if shift overlap logic rejects).

**Return value:** `outcome` object with counts of each result type.

---

## 3. Authentication (HMAC-SHA256)

### How hardware endpoints are authenticated today

**Reference:** `apps/api/src/interfaces/http/hardware/v1/iclock.controller.ts`, `main.ts`

ADMS devices **cannot send auth headers** (many only support HTTP, no TLS, limited header support). The current ADMS flow is:
1. Devices are identified by `SN` (serial number) query parameter.
2. No signature is used; the endpoint is `@Public()` and trusts that only registered serials get a handshake.
3. Devices that query with an unknown serial never receive a handshake response (404 or no ServerVer field), so they don't proceed.

**Security gap:** Network-local unauthenticated endpoints; assumes device-to-server are on a trusted LAN or IPsec tunnel.

### Recommended authentication for the bridge push

Since the **bridge is on the same LAN as the device** but **pushes to a remote HTTPS server** (CoreOne on Railway), it should use **HMAC-SHA256** to prevent spoofing and tampering:

**Specification (from context):**
- Header `X-ZKB-Timestamp`: Unix seconds (must be within 5 minutes of server time).
- Header `X-ZKB-Signature`: `sha256=<hex of HMAC-SHA256(secret, `${timestamp}.${rawBody}`)>`.
- Constant-time comparison for signature verification.
- Reject if `|now - X-ZKB-Timestamp| > 300` seconds.

### Where to store the shared secret

**Options:**
1. **Per-device row (devices.config):** Add field `zkbSecret` to the device config. Allows different secrets per device; enables rotation by updating the device row.
2. **Environment variable (ZK_BRIDGE_SECRET):** Single shared secret for all bridges. Simpler but requires coordination across all deployed bridges.

**Recommendation:** **Per-device row in devices.config** (like `attendanceFrom` and `duplicateScanMinutes`). This allows:
- Different secrets for different bridge servers.
- Rotation by editing the device row (without redeploying).
- Audit trail (edited_at tracking).

### Constant-time compare and implementation

**Node.js (built-in):**
```typescript
import { timingSafeEqual } from 'crypto';

const expected = Buffer.from(receivedSignature, 'hex');
const computed = Buffer.from(hmacHex, 'hex');
if (expected.length !== computed.length) {
  throw new Error('Signature mismatch');
}
if (!timingSafeEqual(expected, computed)) {
  throw new Error('Signature verification failed');
}
```

### Getting the raw body in NestJS

**Current setup (main.ts:34–37):**
```typescript
// ADMS devices POST text/plain; must precede global body parsers.
app.use(`/${ADMS_ROUTE_PREFIX}`, text({ type: () => true, limit: API_CONFIG.requestBodyLimit }));
app.use(json({ limit: API_CONFIG.requestBodyLimit }));
```

For the bridge endpoint, **set up a custom middleware before the global parsers** to capture the raw body:

```typescript
// In main.ts, before app.use(json(...)):
app.use('/api/bridge/attendance', (req: Request, res: Response, next: NextFunction) => {
  let rawBody = '';
  req.on('data', (chunk: Buffer) => {
    rawBody += chunk.toString('utf8');
  });
  req.on('end', () => {
    (req as any).rawBody = rawBody;
    next();
  });
});
```

Then in the controller, inject it:
```typescript
@Post('attendance')
async receiveAttendance(
  @Req() req: Request,
  @Body() body: ZkBridgePayload,
) {
  const rawBody = (req as any).rawBody as string;
  // Use rawBody for signature verification
}
```

**Alternative (simpler for NestJS):** Use `express.raw()` and manually parse JSON inside the handler.

---

## 4. Global Validation/Rate Limits and Body Size Impact

**Reference:** `apps/api/src/core/config/app-config.ts:16`, `main.ts:35–39`, `app.module.ts`

### Body-size limit

- **Global limit:** `API_CONFIG.requestBodyLimit` (default `25mb`).
- **For the bridge endpoint:** A batch of 200 records with event IDs, timestamps, etc. is typically <100 KB. Well within limit.
- **Decision:** No specific constraint; use the global default.

### Rate limits

- **Global:** `AuthRateLimitMiddleware` on `/web/auth/login`, `/web/auth/signup`, etc. (not on ADMS endpoints).
- **For the bridge endpoint:** Currently no rate limit is set up for ADMS (`iclock.*` is `@Public()` and excluded from TenantMiddleware).
- **Recommendation:** Add a per-device rate limit (e.g., 10 requests/minute per device serial) to prevent flooding. Can be implemented in a custom middleware or inside the service.

### Validation pipes

- **Global:** No global `ValidationPipe` is applied; individual controllers use `ZodValidationPipe` on specific routes.
- **For the bridge endpoint:** Validate the payload schema (Zod or similar) inside the controller or a dedicated pipe.

### Conclusion

**A 200-record batch will not be affected by global limits.** Set up:
1. ✅ Request body parsing (set up middleware for raw body capture before JSON parsing).
2. ✅ Zod schema validation for the bridge payload.
3. ⚠️ Consider per-device rate limiting (optional; depends on deployment scale).

---

## 5. Draft Controller + Service Method

### Controller

```typescript
// apps/api/src/interfaces/http/bridge/v1/zk-bridge.controller.ts
import { Body, Controller, Headers, HttpCode, Inject, Logger, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Public } from '../../../../core/auth/auth.decorators';
import { ZkBridgeService } from '../../../../modules/biometrics/zk-bridge.service';
import { ZkBridgePayload } from './zk-bridge.types';

const ZK_BRIDGE_PAYLOAD_SCHEMA = z.object({
  schema: z.literal('zk-bridge.attendance.v1'),
  deviceId: z.string().min(1).max(100),
  deviceSerial: z.string().min(1).max(100),
  sentAt: z.string().datetime({ offset: true }),
  records: z.array(
    z.object({
      eventId: z.string().regex(/^[0-9a-f]{32}$/i),
      enrollNumber: z.string(),
      timestamp: z.string().datetime({ offset: true }),
      verifyMode: z.number().int(),
      inOutMode: z.number().int(),
      workCode: z.number().int(),
    }),
  ),
});

@Public()
@Controller('bridge/attendance')
export class ZkBridgeController {
  private readonly logger = new Logger(ZkBridgeController.name);

  constructor(@Inject(ZkBridgeService) private readonly zkBridgeService: ZkBridgeService) {}

  @Post()
  @HttpCode(200)
  async receiveAttendance(
    @Headers('x-zkb-timestamp') timestampHeader: string | undefined,
    @Headers('x-zkb-signature') signatureHeader: string | undefined,
    @Body() body: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const rawBody = (req as any).rawBody as string;

    // Validate HMAC signature and timestamp freshness
    const validationError = await this.zkBridgeService.validateRequest(
      rawBody,
      timestampHeader,
      signatureHeader,
    );
    if (validationError) {
      this.logger.warn(`ZK Bridge validation failed: ${validationError}`);
      res.status(401).json({ error: validationError });
      return;
    }

    // Parse and validate payload schema
    const parseResult = ZK_BRIDGE_PAYLOAD_SCHEMA.safeParse(body);
    if (!parseResult.success) {
      this.logger.warn(`ZK Bridge invalid schema: ${parseResult.error.message}`);
      res.status(400).json({ error: 'Invalid schema' });
      return;
    }

    const payload = parseResult.data;

    // Process the batch
    const result = await this.zkBridgeService.processAttendanceBatch(payload, rawBody);
    res.status(200).json(result);
  }
}
```

### Service

```typescript
// apps/api/src/modules/biometrics/zk-bridge.service.ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { formatInTimeZone, utcToZonedTime } from 'date-fns-tz';
import { DrizzleProvider } from '../../core/database/drizzle.provider';
import { TenantContextService } from '../../core/tenant/tenant-context.service';
import { AttendanceService } from '../attendance/attendance.service';
import { normalizeDeviceSerial } from './adms.util';
import { ZkBridgePayload } from '../../interfaces/http/bridge/v1/zk-bridge.types';

@Injectable()
export class ZkBridgeService {
  private readonly logger = new Logger(ZkBridgeService.name);

  constructor(
    @Inject(DrizzleProvider) private readonly drizzle: DrizzleProvider,
    @Inject(TenantContextService) private readonly tenantContextService: TenantContextService,
    @Inject(AttendanceService) private readonly attendanceService: AttendanceService,
  ) {}

  /**
   * Validates HMAC-SHA256 signature and timestamp freshness.
   * Returns error message if invalid, null if valid.
   */
  async validateRequest(
    rawBody: string,
    timestampHeader: string | undefined,
    signatureHeader: string | undefined,
  ): Promise<string | null> {
    if (!timestampHeader || !signatureHeader) {
      return 'Missing X-ZKB-Timestamp or X-ZKB-Signature header';
    }

    // Parse timestamp
    const unixSeconds = Number.parseInt(timestampHeader, 10);
    if (!Number.isFinite(unixSeconds)) {
      return 'Invalid X-ZKB-Timestamp format';
    }

    // Check freshness (within 5 minutes)
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - unixSeconds) > 300) {
      return 'Timestamp outside 5-minute window';
    }

    // Verify signature
    const deviceSerial = this.extractDeviceSerialFromBody(rawBody);
    if (!deviceSerial) {
      return 'Could not extract deviceSerial from body';
    }

    const device = await this.lookupDeviceBySerial(deviceSerial);
    if (!device) {
      return 'Device not found'; // 404 is handled by caller
    }

    const secret = this.extractZkbSecret(device.config);
    if (!secret) {
      return 'Device has no ZK Bridge secret configured';
    }

    const signaturePayload = `${unixSeconds}.${rawBody}`;
    const computed = createHmac('sha256', secret).update(signaturePayload).digest('hex');
    const received = signatureHeader.replace(/^sha256=/, '');

    try {
      const expectedBuf = Buffer.from(received, 'hex');
      const computedBuf = Buffer.from(computed, 'hex');
      if (expectedBuf.length !== computedBuf.length) {
        return 'Signature mismatch (length)';
      }
      if (!timingSafeEqual(expectedBuf, computedBuf)) {
        return 'Signature verification failed';
      }
    } catch (error) {
      return `Signature comparison error: ${error instanceof Error ? error.message : String(error)}`;
    }

    return null;
  }

  /**
   * Processes an at-least-once attendance batch.
   */
  async processAttendanceBatch(payload: ZkBridgePayload, rawBody: string) {
    // Extract device serial and normalize
    const serial = normalizeDeviceSerial(payload.deviceSerial);
    if (!serial) {
      return { error: 'Invalid deviceSerial format', dropped: 0, recorded: 0 };
    }

    // Look up device
    const device = await this.lookupDeviceBySerial(serial);
    if (!device) {
      this.logger.warn(`ZK Bridge: device ${serial} not found`);
      return { error: 'Device not registered', dropped: 0, recorded: 0 };
    }

    // Handle soft-deleted device
    if (device.deletedAt) {
      this.logger.warn(`ZK Bridge: device ${serial} is soft-deleted`);
      return { error: 'Device is soft-deleted', dropped: payload.records.length, recorded: 0 };
    }

    // Get device settings and tenant timezone
    const settings = this.readZkBridgeDeviceSettings(device.config);
    const timezone = await this.tenantContextService.getTimezone(device.tenantId);

    // Convert ZK Bridge records to biometric punches
    const { punches, dropCounts } = this.convertRecordsToPunches(
      payload.records,
      timezone,
      device.createdAt,
    );

    // Call recordBiometricPunches
    const outcome = await this.attendanceService.recordBiometricPunches(device.tenantId, {
      deviceId: device.id,
      notBeforeDay: settings.attendanceFrom,
      duplicateWindowMinutes: settings.duplicateScanMinutes,
      punches,
    });

    const totalDropped =
      Object.values(dropCounts).reduce((sum, count) => sum + count, 0) +
      Object.entries(outcome)
        .filter(([k]) => k !== 'RECORDED')
        .reduce((sum, [, count]) => sum + (count as number), 0);

    this.logger.log(
      `ZK Bridge batch device=${device.id} received=${payload.records.length} ` +
        `${JSON.stringify({ ...outcome, ...dropCounts })}`,
    );

    return {
      schema: 'zk-bridge.attendance.v1',
      recorded: (outcome.RECORDED as number) || 0,
      dropped: totalDropped,
      details: { ...outcome, ...dropCounts },
    };
  }

  private extractDeviceSerialFromBody(rawBody: string): string | null {
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      return typeof parsed.deviceSerial === 'string' ? parsed.deviceSerial : null;
    } catch {
      return null;
    }
  }

  private async lookupDeviceBySerial(
    serial: string,
  ): Promise<{ id: string; tenantId: string; config: unknown; createdAt: Date; deletedAt: Date | null } | null> {
    const { client, release } = await this.drizzle.getSuperClient();
    try {
      const result = await client.query<{
        id: string;
        tenantId: string;
        config: unknown;
        createdAt: Date;
        deletedAt: Date | null;
      }>(
        `SELECT id, tenant_id AS "tenantId", config, created_at AS "createdAt", deleted_at AS "deletedAt"
           FROM devices WHERE serial_number = $1 LIMIT 1`,
        [serial],
      );
      return result.rows[0] || null;
    } finally {
      release();
    }
  }

  private extractZkbSecret(config: unknown): string | null {
    if (!config || typeof config !== 'object') return null;
    const secret = (config as Record<string, unknown>).zkbSecret;
    return typeof secret === 'string' && secret.trim() ? secret.trim() : null;
  }

  private readZkBridgeDeviceSettings(
    config: unknown,
  ): { attendanceFrom: string | null; duplicateScanMinutes: number } {
    const source = (config && typeof config === 'object' ? config : {}) as Record<string, unknown>;
    const from = source.attendanceFrom;
    const minutes = source.duplicateScanMinutes;
    return {
      attendanceFrom: typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : null,
      duplicateScanMinutes:
        typeof minutes === 'number' && Number.isFinite(minutes)
          ? Math.min(Math.max(Math.trunc(minutes), 0), 30)
          : 2,
    };
  }

  private convertRecordsToPunches(
    records: ZkBridgePayload['records'],
    timezone: string,
    deviceCreatedAt: Date,
  ): { punches: Array<{ employeeNumber: number; localTimestamp: string }>; dropCounts: Record<string, number> } {
    const punches: Array<{ employeeNumber: number; localTimestamp: string }> = [];
    const dropCounts: Record<string, number> = {};

    for (const record of records) {
      // Parse enrollNumber as integer
      if (!/^\d{1,9}$/.test(record.enrollNumber)) {
        dropCounts['NON_NUMERIC_USER_ID'] = (dropCounts['NON_NUMERIC_USER_ID'] || 0) + 1;
        continue;
      }

      const employeeNumber = Number.parseInt(record.enrollNumber, 10);

      // Convert ISO timestamp (with offset) to device-local wall time
      try {
        const date = new Date(record.timestamp);
        const localTimestamp = formatInTimeZone(date, timezone, 'yyyy-MM-dd HH:mm:ss');
        punches.push({ employeeNumber, localTimestamp });
      } catch (error) {
        dropCounts['INVALID_TIME'] = (dropCounts['INVALID_TIME'] || 0) + 1;
      }
    }

    return { punches, dropCounts };
  }
}
```

### Types

```typescript
// apps/api/src/interfaces/http/bridge/v1/zk-bridge.types.ts
export interface ZkBridgePayload {
  schema: 'zk-bridge.attendance.v1';
  deviceId: string;
  deviceSerial: string;
  sentAt: string;
  records: Array<{
    eventId: string;
    enrollNumber: string;
    timestamp: string;
    verifyMode: number;
    inOutMode: number;
    workCode: number;
  }>;
}
```

---

## 6. Test Cases

### Unit tests (service layer)

```typescript
describe('ZkBridgeService', () => {
  it('should accept valid signature and timestamp', async () => {
    // Arrange
    const secret = 'test-secret';
    const rawBody = '{"schema":"zk-bridge.attendance.v1",...}';
    const unixSeconds = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', secret)
      .update(`${unixSeconds}.${rawBody}`)
      .digest('hex');

    // Act
    const error = await service.validateRequest(
      rawBody,
      unixSeconds.toString(),
      `sha256=${signature}`,
    );

    // Assert
    expect(error).toBeNull();
  });

  it('should reject bad signature', async () => {
    const unixSeconds = Math.floor(Date.now() / 1000);
    const error = await service.validateRequest(
      '{"data":"test"}',
      unixSeconds.toString(),
      'sha256=00000000000000000000000000000000',
    );
    expect(error).toContain('Signature verification failed');
  });

  it('should reject stale timestamp (> 5 minutes)', async () => {
    const staleUnixSeconds = Math.floor(Date.now() / 1000) - 400; // 6+ mins ago
    const error = await service.validateRequest(
      '{"data":"test"}',
      staleUnixSeconds.toString(),
      'sha256=anyvalue',
    );
    expect(error).toContain('Timestamp outside 5-minute window');
  });

  it('should handle duplicate batch (idempotent)', async () => {
    // Send the same batch twice
    const payload = {
      schema: 'zk-bridge.attendance.v1',
      deviceId: 'front-door',
      deviceSerial: 'TEST123',
      sentAt: '2026-11-30T21:00:00+05:30',
      records: [
        {
          eventId: '00000000000000000000000000000001',
          enrollNumber: '1',
          timestamp: '2026-11-30T18:03:13+05:30',
          verifyMode: 1,
          inOutMode: 255,
          workCode: 0,
        },
      ],
    };

    // First call
    const result1 = await service.processAttendanceBatch(payload, JSON.stringify(payload));
    expect(result1.recorded).toBeGreaterThan(0);

    // Second call (same batch)
    const result2 = await service.processAttendanceBatch(payload, JSON.stringify(payload));
    // Should drop as DUPLICATE, not error
    expect(result2.dropped).toBeGreaterThan(0);
  });

  it('should handle unknown serial (return 2xx with error info)', async () => {
    const payload = {
      schema: 'zk-bridge.attendance.v1',
      deviceId: 'unknown',
      deviceSerial: 'UNKNOWN_SERIAL',
      sentAt: '2026-11-30T21:00:00+05:30',
      records: [],
    };
    const result = await service.processAttendanceBatch(payload, JSON.stringify(payload));
    expect(result.error).toContain('not registered');
  });

  it('should handle soft-deleted device (return 2xx)', async () => {
    // Mock a soft-deleted device
    const payload = {
      schema: 'zk-bridge.attendance.v1',
      deviceId: 'deleted',
      deviceSerial: 'DELETED_SERIAL',
      sentAt: '2026-11-30T21:00:00+05:30',
      records: [{ enrollNumber: '1', timestamp: '2026-11-30T18:03:13+05:30', ... }],
    };
    const result = await service.processAttendanceBatch(payload, JSON.stringify(payload));
    expect(result.error).toContain('soft-deleted');
  });

  it('should handle unknown enrollNumber (return 2xx, count as dropped)', async () => {
    const payload = {
      schema: 'zk-bridge.attendance.v1',
      deviceId: 'front-door',
      deviceSerial: 'VALID_SERIAL',
      sentAt: '2026-11-30T21:00:00+05:30',
      records: [
        {
          eventId: '00000000000000000000000000000002',
          enrollNumber: '99999', // Non-existent employee
          timestamp: '2026-11-30T18:03:13+05:30',
          verifyMode: 1,
          inOutMode: 255,
          workCode: 0,
        },
      ],
    };
    const result = await service.processAttendanceBatch(payload, JSON.stringify(payload));
    expect(result.details.UNKNOWN_EMPLOYEE).toBeGreaterThan(0);
    expect(result.error).toBeUndefined(); // Not an error, just dropped
  });

  it('should handle record before attendanceFrom (return 2xx, count as dropped)', async () => {
    const payload = {
      schema: 'zk-bridge.attendance.v1',
      deviceId: 'front-door',
      deviceSerial: 'VALID_SERIAL',
      sentAt: '2026-11-30T21:00:00+05:30',
      records: [
        {
          eventId: '00000000000000000000000000000003',
          enrollNumber: '1',
          timestamp: '2026-01-01T10:00:00+05:30', // Before attendanceFrom
          verifyMode: 1,
          inOutMode: 255,
          workCode: 0,
        },
      ],
    };
    const result = await service.processAttendanceBatch(payload, JSON.stringify(payload));
    expect(result.details.BEFORE_GO_LIVE).toBeGreaterThan(0);
  });

  it('should convert ISO timestamps with offset to device-local wall time', async () => {
    const isoWithOffset = '2026-11-30T18:03:13+05:30';
    const timezone = 'Asia/Kolkata';
    const { punches } = service['convertRecordsToPunches'](
      [
        {
          eventId: '00000000000000000000000000000004',
          enrollNumber: '1',
          timestamp: isoWithOffset,
          verifyMode: 1,
          inOutMode: 255,
          workCode: 0,
        },
      ],
      timezone,
      new Date(),
    );
    expect(punches[0].localTimestamp).toBe('2026-11-30 18:03:13');
  });

  it('should handle non-numeric enrollNumber (return 2xx, count as NON_NUMERIC_USER_ID)', async () => {
    const payload = {
      schema: 'zk-bridge.attendance.v1',
      deviceId: 'front-door',
      deviceSerial: 'VALID_SERIAL',
      sentAt: '2026-11-30T21:00:00+05:30',
      records: [
        {
          eventId: '00000000000000000000000000000005',
          enrollNumber: 'ABC123', // Non-numeric
          timestamp: '2026-11-30T18:03:13+05:30',
          verifyMode: 1,
          inOutMode: 255,
          workCode: 0,
        },
      ],
    };
    const result = await service.processAttendanceBatch(payload, JSON.stringify(payload));
    expect(result.details.NON_NUMERIC_USER_ID).toBeGreaterThan(0);
  });
});
```

### Integration tests (controller + service)

- **Valid batch:** POST with correct signature, valid device serial, known employees → 200 with `recorded` count.
- **Partial replay must not regress the day (the case that motivated the ledger):** state `CHECK_IN 09:00` / `CHECK_OUT 18:00`, then POST a batch `[09:00, 13:00]` whose `eventId`s were already ingested -> 2xx, checkout stays 18:00, no new attendance event.
- **Ledger rollback:** make `recordBiometricPunches` throw -> 5xx and no ledger rows remain, so the retry records the punches.
- **Duplicate batch:** POST same payload twice → Second is 200 with `dropped` count (not error).
- **Bad signature:** POST with wrong `X-ZKB-Signature` → 401.
- **Stale timestamp:** POST with `X-ZKB-Timestamp` > 5 minutes old → 401.
- **Unknown serial:** POST with unregistered device serial → 200 with `error: "Device not registered"`.
- **Soft-deleted device:** POST to a soft-deleted serial → 200 with `error: "Device is soft-deleted"`.
- **Invalid schema:** POST with missing required fields → 400.
- **Large batch (200 records):** POST batch with 200 records → 200 (no body-size error).

---

## 7. Schema and Migration

**One new table is needed (see "READ FIRST" above: `zk_bridge_events`).** The rest needs no schema change: The existing `devices` table already supports:
- `serial_number` (lookup key).
- `config` (JSON, stores per-device settings like `attendanceFrom`, `duplicateScanMinutes`).
- `tenant_id` (device ownership).
- `deleted_at` (soft-delete).

**Optional migration (future):** Add `config.zkbSecret` field documentation and ensure device creation forms allow setting it.

**New controller and service files only;** no database changes required.

---

## Implementation Checklist

- [ ] **Middleware:** Add raw body capture middleware in `main.ts` before JSON parser.
- [ ] **Controller:** Create `zk-bridge.controller.ts` with `@Post('bridge/attendance')` endpoint.
- [ ] **Service:** Implement `zk-bridge.service.ts` with signature validation and record conversion.
- [ ] **Module:** Register controller + service in `biometrics.module.ts`.
- [ ] **Types:** Define `ZkBridgePayload` interface.
- [ ] **Tests:** Unit tests for signature validation, timestamp freshness, record conversion, deduplication.
- [ ] **Integration tests:** E2E tests for valid/invalid requests.
- [ ] **Device setup:** Document how to set `config.zkbSecret` on the Hardware page.
- [ ] **Logging:** Ensure all drops and errors are logged with device ID and counts.
- [ ] **Rate limiting (optional):** Implement per-device rate limit if scale requires it.

---

## Implementation Notes

1. **Soft-delete safety:** Always check `deleted_at IS NOT NULL` after looking up device; never serve requests to deleted devices.
2. **Timezone correctness:** Use tenant's timezone (from `tenantContextService.getTimezone()`) for all conversions; never assume UTC or device timezone.
3. **Idempotency:** NOT provided by `recordBiometricPunches` (see "READ FIRST"); use the `zk_bridge_events` ledger.
4. **At-least-once delivery:** Sender retries on 4xx errors; always respond 2xx for successful processing or expected drops.
5. **Error vs. dropped:** 2xx responses include drops in the body; 4xx responses are for auth/schema/device-not-found errors only.
6. **Signature constant-time compare:** Always use `timingSafeEqual` to prevent timing attacks.
7. **Timestamp validation:** Verify within 5 minutes to prevent replay attacks; consider clock skew in deployment environments.
