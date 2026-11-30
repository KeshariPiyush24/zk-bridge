// Push loop: reads new punches from each device and POSTs them to CoreOne (outbound HTTPS only).
//
// Delivery is at-least-once and the device itself is the durable queue: the watermark only advances after the
// receiver answers 2xx, so a crash, reboot or outage never loses a punch (the device still holds it). The receiver
// must be idempotent on `eventId`. State is one small JSON file; losing it just re-sends from ZKB_PUSH_INITIAL.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { Device } from "../registry.js";
import type { DevicePool } from "../worker/DevicePool.js";
import { makeCaller } from "../sdk.js";
import { type Punch, readAttendanceCount, readDeviceNow, readPunches, readSerial } from "../attendance.js";

export const PUSH_SCHEMA = "zk-bridge.attendance.v1";

export interface PushOptions {
  url: string;
  secret: string;
  intervalMs: number;
  batchSize: number;
  stateFile: string;
  /** `now` | `all` | ISO 8601 instant */
  initial: string;
  /** null = every device in the registry */
  deviceIds: string[] | null;
  fullScanMs: number;
  timeoutMs: number;
}

interface Logger {
  info(o: object, msg?: string): void;
  warn(o: object, msg?: string): void;
  error(o: object, msg?: string): void;
}

export interface PushDeps {
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
}

interface DeviceState {
  /** False until ZKB_PUSH_INITIAL has been applied to this device. */
  initialised: boolean;
  /** Epoch ms of the newest acknowledged punch; null = nothing acknowledged yet and start from the beginning. */
  watermarkMs: number | null;
  /** eventIds already acknowledged AT the watermark second (so equal-second punches are neither lost nor re-sent). */
  seenAtWatermark: string[];
  lastCount: number | null;
  lastFullScanAt: number;
}
interface StateFile {
  version: 1;
  devices: Record<string, DeviceState>;
}

export interface DeviceStatus {
  deviceId: string;
  watermark: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  nextAttemptAt: string | null;
  recordsPushed: number;
}

/** HMAC-SHA256 over `${timestamp}.${rawBody}`, hex. The receiver recomputes this over the exact bytes it received. */
export function signBody(secret: string, timestamp: string, rawBody: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export function eventId(serial: string, p: Punch): string {
  return crypto
    .createHash("sha256")
    .update(`${serial}|${p.enrollNumber}|${p.timestamp}|${p.verifyMode}|${p.inOutMode}`)
    .digest("hex")
    .slice(0, 32);
}

class PushHttpError extends Error {
  constructor(public status: number, body: string) {
    super(`receiver answered HTTP ${status}${body ? `: ${body}` : ""}`);
  }
}

const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 300_000;

export class Pusher {
  private state: StateFile;
  private status = new Map<string, DeviceStatus>();
  private serials = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private stopped = true;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(
    private opts: PushOptions,
    private registry: Map<string, Device>,
    private pool: DevicePool,
    private log: Logger,
    deps: PushDeps = {}
  ) {
    this.fetchFn = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    for (const id of this.deviceIds()) {
      if (!registry.has(id)) throw new Error(`ZKB_PUSH_DEVICES references unknown device "${id}"`);
    }
    this.state = this.loadState();
  }

  private deviceIds(): string[] {
    return this.opts.deviceIds ?? [...this.registry.keys()];
  }

  private loadState(): StateFile {
    try {
      const raw = JSON.parse(fs.readFileSync(this.opts.stateFile, "utf8"));
      if (raw?.version === 1 && typeof raw.devices === "object") return raw as StateFile;
      throw new Error("unrecognised state file");
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        // never crash-loop on a damaged file, and never delete it: keep it for inspection
        const keep = `${this.opts.stateFile}.corrupt-${this.now()}`;
        try {
          fs.renameSync(this.opts.stateFile, keep);
        } catch {
          /* best effort */
        }
        this.log.warn({ stateFile: this.opts.stateFile, kept: keep, err: String(err?.message ?? err) }, "push state unreadable; starting from ZKB_PUSH_INITIAL (receiver dedupes)");
      }
      return { version: 1, devices: {} };
    }
  }

  private saveState(): void {
    fs.mkdirSync(path.dirname(this.opts.stateFile), { recursive: true });
    const tmp = `${this.opts.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.opts.stateFile);
  }

  private statusOf(id: string): DeviceStatus {
    let s = this.status.get(id);
    if (!s) {
      s = { deviceId: id, watermark: null, lastAttemptAt: null, lastSuccessAt: null, lastError: null, consecutiveFailures: 0, nextAttemptAt: null, recordsPushed: 0 };
      this.status.set(id, s);
    }
    return s;
  }

  getStatus() {
    const u = new URL(this.opts.url);
    return {
      enabled: true,
      target: `${u.origin}${u.pathname}`,
      intervalMs: this.opts.intervalMs,
      batchSize: this.opts.batchSize,
      devices: this.deviceIds().map((id) => {
        const s = this.statusOf(id);
        const wm = this.state.devices[id]?.watermarkMs ?? null;
        return { ...s, watermark: wm === null ? null : new Date(wm).toISOString() };
      }),
    };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(1000);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.inFlight?.catch(() => undefined);
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.runOnce().finally(() => {
        this.inFlight = null;
        this.schedule(this.opts.intervalMs);
      });
    }, ms);
  }

  /** One pass over all devices. Never throws: failures are recorded per device and retried with backoff. */
  async runOnce(): Promise<void> {
    for (const id of this.deviceIds()) {
      const st = this.statusOf(id);
      const t = this.now();
      if (st.nextAttemptAt && Date.parse(st.nextAttemptAt) > t) continue;
      st.lastAttemptAt = new Date(t).toISOString();
      try {
        await this.syncDevice(this.registry.get(id)!);
        st.lastSuccessAt = new Date(this.now()).toISOString();
        st.lastError = null;
        st.consecutiveFailures = 0;
        st.nextAttemptAt = null;
      } catch (err: any) {
        st.consecutiveFailures += 1;
        st.lastError = String(err?.message ?? err);
        const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (st.consecutiveFailures - 1));
        const wait = Math.round(base * (0.8 + 0.4 * this.random()));
        st.nextAttemptAt = new Date(this.now() + wait).toISOString();
        const permanent = err instanceof PushHttpError && err.status >= 400 && err.status < 500 && ![408, 429].includes(err.status);
        this.log[permanent ? "error" : "warn"](
          { deviceId: id, failures: st.consecutiveFailures, retryInMs: wait, permanent, err: st.lastError },
          permanent ? "push rejected by receiver (check URL/secret/receiver); will keep retrying" : "push cycle failed; will retry"
        );
      }
    }
  }

  private async syncDevice(device: Device): Promise<void> {
    const c = makeCaller(this.pool, device);
    const st = (this.state.devices[device.id] ??= { initialised: false, watermarkMs: null, seenAtWatermark: [], lastCount: null, lastFullScanAt: 0 });

    const count = await readAttendanceCount(c, device);
    const t = this.now();
    if (st.initialised && st.lastCount === count && t - st.lastFullScanAt < this.opts.fullScanMs) return; // nothing new

    if (!st.initialised) {
      if (this.opts.initial === "now") st.watermarkMs = await readDeviceNow(c, device);
      else if (this.opts.initial !== "all") st.watermarkMs = Date.parse(this.opts.initial);
      st.initialised = true;
      this.saveState();
    }

    let serial = this.serials.get(device.id);
    if (!serial) {
      serial = await readSerial(c, device);
      this.serials.set(device.id, serial);
    }

    const punches = await readPunches(c, device);
    const wm = st.watermarkMs;
    const seen = new Set(st.seenAtWatermark);
    const byId = new Map<string, Punch>();
    for (const p of punches) {
      if (wm !== null && (p.at < wm || (p.at === wm && seen.has(eventId(serial, p))))) continue;
      byId.set(eventId(serial, p), p); // same second/user/mode twice is one event to the receiver
    }
    const fresh = [...byId.entries()];

    for (let i = 0; i < fresh.length; i += this.opts.batchSize) {
      const batch = fresh.slice(i, i + this.opts.batchSize);
      await this.post(device, serial, batch);
      const last = batch[batch.length - 1]![1].at;
      const keep = st.watermarkMs === last ? st.seenAtWatermark : [];
      st.seenAtWatermark = [...keep, ...batch.filter(([, p]) => p.at === last).map(([id]) => id)];
      st.watermarkMs = last;
      this.saveState(); // durable before the next batch: a crash re-sends at most one batch
      this.statusOf(device.id).recordsPushed += batch.length;
    }

    st.lastCount = count; // the count read BEFORE the table: a punch landing in between triggers another scan
    st.lastFullScanAt = t;
    this.saveState();
    if (fresh.length > 0) this.log.info({ deviceId: device.id, pushed: fresh.length }, "pushed punches");
  }

  private async post(device: Device, serial: string, batch: [string, Punch][]): Promise<void> {
    const body = JSON.stringify({
      schema: PUSH_SCHEMA,
      deviceId: device.id,
      deviceSerial: serial,
      sentAt: new Date(this.now()).toISOString(),
      records: batch.map(([id, p]) => ({
        eventId: id,
        enrollNumber: p.enrollNumber,
        timestamp: p.timestamp,
        verifyMode: p.verifyMode,
        inOutMode: p.inOutMode,
        workCode: p.workCode,
      })),
    });
    const ts = String(Math.floor(this.now() / 1000));
    const res = await this.fetchFn(this.opts.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "zk-bridge",
        "x-zkb-timestamp": ts,
        "x-zkb-signature": `sha256=${signBody(this.opts.secret, ts, body)}`,
      },
      body,
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });
    if (!res.ok) throw new PushHttpError(res.status, (await res.text().catch(() => "")).slice(0, 200));
    await res.arrayBuffer().catch(() => undefined); // drain the connection
  }
}

export function pusherFromConfig(
  config: import("../config.js").Config,
  registry: Map<string, Device>,
  pool: DevicePool,
  log: Logger
): Pusher | null {
  if (!config.ZKB_PUSH_URL) return null;
  const ids = config.ZKB_PUSH_DEVICES?.split(",").map((x) => x.trim()).filter(Boolean);
  return new Pusher(
    {
      url: config.ZKB_PUSH_URL,
      secret: config.ZKB_PUSH_SECRET!,
      intervalMs: config.ZKB_PUSH_INTERVAL_MS,
      batchSize: config.ZKB_PUSH_BATCH_SIZE,
      stateFile: config.ZKB_PUSH_STATE_FILE,
      initial: config.ZKB_PUSH_INITIAL,
      deviceIds: ids && ids.length > 0 ? ids : null,
      fullScanMs: config.ZKB_PUSH_FULL_SCAN_MS,
      timeoutMs: config.ZKB_PUSH_TIMEOUT_MS,
    },
    registry,
    pool,
    log
  );
}
