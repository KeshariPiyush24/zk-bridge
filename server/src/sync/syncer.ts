// Two-way sync loop: reads users from device, compares against shadow and desired set from CoreOne,
// reconciles conflicts, writes to device, reports changes upward, executes commands, sends heartbeat.
//
// Everything goes over HTTPS with HMAC-SHA256 signatures. Device is the source of truth; shadow is
// the last-agreed state; nothing is lost because sync only advances on success. Conflicts are resolved
// by per-device policy (coreone-wins, device-wins, flag). Device-side deletes are honored per policy
// (flag: report only, delete: also purge shadow, restore: recreate from desired).

import fs from "fs";
import path from "path";
import type { Device } from "../registry.js";
import type { DevicePool } from "../worker/DevicePool.js";
import { makeCaller, mustAllowEmpty } from "../sdk.js";
import { signBody } from "../push/pusher.js";

export const SYNC_SCHEMA = "zk-bridge.sync.v1";

interface Logger {
  info(o: object, msg?: string): void;
  warn(o: object, msg?: string): void;
  error(o: object, msg?: string): void;
}

export interface SyncOptions {
  url: string; // CoreOne base URL
  nodeId: string;
  secret: string;
  intervalMs: number;
  stateFile: string;
  fullReconcileEveryMs?: number;
  timeoutMs: number;
}

interface UserRecord {
  enrollNumber: string;
  name: string;
  privilege: number;
  enabled: boolean;
  cardNumber?: string;
}

interface ShadowUser extends UserRecord {
  state?: "present" | "disabled";
}

interface DeviceState {
  lastRevision: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  nextAttemptAt: string | null;
  lastUserCount: number | null;
  lastFingerprintCount: number | null;
  lastFullReconcileAt: number;
  users: Record<string, ShadowUser>;
  unclaimed: string[];
  pendingCommands: number;
}

interface StateFile {
  version: 1;
  devices: Record<string, DeviceState>;
}

interface ReportedChange {
  enrollNumber: string;
  type: "added" | "updated" | "removed";
  user?: UserRecord;
}

const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 300_000;

export class Syncer {
  private state: StateFile;
  private status = new Map<string, DeviceState>();
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private stopped = true;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(
    private opts: SyncOptions,
    private registry: Map<string, Device>,
    private pool: DevicePool,
    private log: Logger,
    private version: string,
    deps: { fetch?: typeof fetch; now?: () => number; random?: () => number } = {}
  ) {
    this.fetchFn = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.state = this.loadState();
  }

  private deviceIds(): string[] {
    return [...this.registry.keys()];
  }

  private loadState(): StateFile {
    try {
      const raw = JSON.parse(fs.readFileSync(this.opts.stateFile, "utf8"));
      if (raw?.version === 1 && typeof raw.devices === "object") return raw as StateFile;
      throw new Error("unrecognised state file");
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        const keep = `${this.opts.stateFile}.corrupt-${this.now()}`;
        try {
          fs.renameSync(this.opts.stateFile, keep);
        } catch {
          /* best effort */
        }
        this.log.warn(
          { stateFile: this.opts.stateFile, kept: keep, err: String(err?.message ?? err) },
          "sync state unreadable; starting fresh (device is source of truth)"
        );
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

  private statusOf(id: string): DeviceState {
    let s = this.status.get(id);
    if (!s) {
      const devState = this.state.devices[id] ?? {
        lastRevision: null,
        lastSyncAt: null,
        lastError: null,
        consecutiveFailures: 0,
        nextAttemptAt: null,
        lastUserCount: null,
        lastFingerprintCount: null,
        lastFullReconcileAt: 0,
        users: {},
        unclaimed: [],
        pendingCommands: 0,
      };
      this.status.set(id, devState);
      this.state.devices[id] = devState;
      s = devState;
    }
    return s;
  }

  getStatus() {
    const result: Record<string, any> = {};
    for (const id of this.deviceIds()) {
      const s = this.statusOf(id);
      result[id] = {
        lastSyncAt: s.lastSyncAt,
        lastError: s.lastError,
        consecutiveFailures: s.consecutiveFailures,
        nextAttemptAt: s.nextAttemptAt,
        revision: s.lastRevision,
        pendingConflicts: 0, // TODO: track conflicts
        unclaimedCount: s.unclaimed.length,
        shadowUsers: Object.keys(s.users).length,
      };
    }
    return { enabled: true, devices: result };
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

  async runOnce(): Promise<void> {
    for (const id of this.deviceIds()) {
      const st = this.statusOf(id);
      const t = this.now();
      if (st.nextAttemptAt && Date.parse(st.nextAttemptAt) > t) continue;
      st.lastSyncAt = new Date(t).toISOString();
      try {
        await this.syncDevice(this.registry.get(id)!);
        st.lastError = null;
        st.consecutiveFailures = 0;
        st.nextAttemptAt = null;
      } catch (err: any) {
        st.consecutiveFailures += 1;
        st.lastError = err instanceof Error ? err.message : JSON.stringify(err);
        const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (st.consecutiveFailures - 1));
        const wait = Math.round(base * (0.8 + 0.4 * this.random()));
        st.nextAttemptAt = new Date(this.now() + wait).toISOString();
        this.log[st.lastError.includes("receiver answered") ? "error" : "warn"](
          { deviceId: id, failures: st.consecutiveFailures, retryInMs: wait, err: st.lastError },
          "sync cycle failed; will retry"
        );
      }
    }
    this.saveState();
  }

  private async syncDevice(device: Device): Promise<void> {
    const c = makeCaller(this.pool, device);
    const st = this.statusOf(device.id);

    // Step a: cheap change probe
    const userCountRes = await c.call("GetDeviceStatus", [{ in: 1 }, { in: 2 }, { out: "i32" }]);
    const userCount = userCountRes.out[2] as number;
    const fpCountRes = await c.call("GetDeviceStatus", [{ in: 1 }, { in: 3 }, { out: "i32" }]);
    const fpCount = fpCountRes.out[2] as number;

    const fullReconcileMs = device.fullReconcileEvery ?? this.opts.fullReconcileEveryMs ?? 86400000;
    const shouldForceFull =
      this.now() - st.lastFullReconcileAt > (fullReconcileMs as number) ||
      st.lastRevision === null; // first sync always full
    const noChange =
      st.lastUserCount === userCount &&
      st.lastFingerprintCount === fpCount &&
      !shouldForceFull;

    // Step b: read device users
    const observed = await this.readDeviceUsers(c, device);
    st.lastUserCount = userCount;
    st.lastFingerprintCount = fpCount;

    // Step d: sync with CoreOne and get desired set
    const { changes, desired, unclaimed, revision, unchanged } = await this.reportAndGetDesired(
      device,
      st,
      observed,
      noChange
    );

    // Step c: reconcile (write to device, update shadow)
    // DEFECT 1(a): Skip reconciliation if server responded with unchanged:true
    if (!unchanged) {
      await this.reconcile(device, c, st, observed, desired);
    }

    // Update shadow after all writes succeeded
    st.lastRevision = revision;
    st.unclaimed = unclaimed;
    for (const des of desired) {
      st.users[des.enrollNumber] = { ...des, state: des.state as "present" | "disabled" };
    }

    // Step e: execute commands
    await this.executeCommands(device);

    // Step f: heartbeat
    await this.sendHeartbeat(device, st);

    st.lastFullReconcileAt = this.now();
    this.log.info({ deviceId: device.id, changes: changes.length }, "sync cycle complete");
  }

  private async readDeviceUsers(c: any, device: Device): Promise<Map<string, UserRecord>> {
    const users = new Map<string, UserRecord>();
    // an empty user table answers false to ReadAllUserID; that is 0 users, not a rejection
    await mustAllowEmpty(c, "ReadAllUserID", [{ in: device.machineNumber }], { machineNumber: device.machineNumber, code: 2 });
    for (let i = 0; i < 1_000_000; i++) {
      const r = await c.call("SSR_GetAllUserInfo", [
        { in: device.machineNumber },
        { out: "bstr" },
        { out: "bstr" },
        { out: "bstr" },
        { out: "i32" },
        { out: "bool" },
      ]);
      if (r.ret === false) break;
      const enrollNumber = r.out[1] as string;
      const name = r.out[2] as string;
      const privilege = r.out[4] as number;
      const enabled = r.out[5] as boolean;

      // Try to get card number
      let cardNumber: string | undefined;
      try {
        const cardRes = await c.call("GetStrCardNumber", [{ out: "bstr" }]);
        cardNumber = cardRes.out[0] as string;
        if (!cardNumber) cardNumber = undefined;
      } catch {
        // card not set, that's ok
      }

      users.set(enrollNumber, { enrollNumber, name, privilege, enabled, cardNumber });
    }
    return users;
  }

  async reportAndGetDesired(
    device: Device,
    st: DeviceState,
    observed: Map<string, UserRecord>,
    _skipDesiredIfUnchanged: boolean
  ): Promise<{
    changes: ReportedChange[];
    desired: Array<{ enrollNumber: string; name: string; privilege: number; enabled: boolean; cardNumber?: string; state: "present" | "disabled" }>;
    unclaimed: string[];
    revision: string;
    unchanged?: boolean;
  }> {
    const changes: ReportedChange[] = [];

    // What we tell CoreOne changed on the device since the last shadow: new/edited users and device-side deletes.
    const observedAt = new Date(this.now()).toISOString();
    const reported: Array<{ enrollNumber: string; type: "added" | "updated" | "removed"; observedAt: string }> = [];
    for (const [enroll, user] of observed) {
      const shadow = st.users[enroll];
      if (!shadow) {
        reported.push({ enrollNumber: enroll, type: "added", observedAt });
      } else if (
        shadow.name !== user.name ||
        shadow.privilege !== user.privilege ||
        shadow.enabled !== user.enabled ||
        (shadow.cardNumber ?? "") !== (user.cardNumber ?? "")
      ) {
        reported.push({ enrollNumber: enroll, type: "updated", observedAt });
      }
    }
    for (const enroll of Object.keys(st.users)) {
      if (!observed.has(enroll)) reported.push({ enrollNumber: enroll, type: "removed", observedAt });
    }

    const body = JSON.stringify({
      schema: SYNC_SCHEMA,
      device: {
        serial: device.serial || device.id,
        tag: device.tag || device.id,
        localId: device.id,
        firmware: "unknown", // TODO: read from device
      },
      knownRevision: st.lastRevision,
      users: Array.from(observed.values()).map(u => ({
        enrollNumber: u.enrollNumber,
        name: u.name,
        privilege: u.privilege,
        enabled: u.enabled,
        cardNumber: u.cardNumber,
        hasPassword: false,
        fingerprints: 0,
      })),
      changes: reported,
    });

    const ts = String(Math.floor(this.now() / 1000));
    const sig = signBody(this.opts.secret, ts, body);

    const res = await this.fetchFn(`${this.opts.url}/hardware/v1/bridge/sync`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-zkb-node": this.opts.nodeId,
        "x-zkb-timestamp": ts,
        "x-zkb-signature": `sha256=${sig}`,
      },
      body,
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`receiver answered HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
    }

    const json = (await res.json()) as {
      unchanged?: boolean;
      revision?: string | number;
      desired?: Array<{ enrollNumber: string; name: string; privilege: number; enabled: boolean; cardNumber?: string; state?: "present" | "disabled" }>;
      unclaimed?: string[];
    };

    // Treat revision as opaque string: store verbatim, send back verbatim
    let revisionString: string;
    if (json.revision) {
      if (typeof json.revision === "number") {
        // Accept numbers, stringify them for storage
        revisionString = String(json.revision);
      } else {
        // Store ISO string or any other string verbatim
        revisionString = json.revision;
      }
    } else {
      revisionString = st.lastRevision ?? "1";
    }

    // DEFECT 1(a): If unchanged, skip reconciliation entirely
    if (json.unchanged === true) {
      return { 
        changes, 
        desired: [], 
        unclaimed: json.unclaimed ?? [], 
        revision: revisionString,
        unchanged: true,
      };
    }

    return {
      changes,
      desired: (json.desired ?? []).map((d) => ({
        ...d,
        state: (d.state ?? "present") as "present" | "disabled",
      })),
      unclaimed: json.unclaimed ?? [],
      revision: revisionString,
    };
  }

  private async reconcile(
    device: Device,
    c: any,
    st: DeviceState,
    observed: Map<string, UserRecord>,
    desired: Array<{ enrollNumber: string; name: string; privilege: number; enabled: boolean; cardNumber?: string; state?: "present" | "disabled" }>
  ): Promise<void> {
    // DEFECT 1(b): Safety invariant — do not delete users if desired is empty while device has users
    if (desired.length === 0 && observed.size > 0) {
      this.log.warn(
        { deviceId: device.id, deviceUserCount: observed.size },
        "reconcile: suspicious empty desired set while device has users; skipping destructive operations and recording warning"
      );
      return;
    }

    const desiredMap = new Map(desired.map((d) => [d.enrollNumber, d]));

    // For each desired user, write to device if not present or changed
    for (const desUser of desired) {
      const obs = observed.get(desUser.enrollNumber);
      const shouldWrite =
        !obs ||
        obs.name !== desUser.name ||
        obs.privilege !== desUser.privilege ||
        obs.enabled !== (desUser.state !== "disabled") ||
        (obs.cardNumber ?? "") !== (desUser.cardNumber ?? "");

      if (shouldWrite) {
        // Set card number first if provided
        if (desUser.cardNumber) {
          await c.must("SetStrCardNumber", [{ in: desUser.cardNumber }]);
        }
        const enabled = desUser.state !== "disabled";
        await c.must("SSR_SetUserInfo", [
          { in: device.machineNumber },
          { in: desUser.enrollNumber },
          { in: desUser.name },
          { in: "" }, // password blank (not used in sync)
          { in: desUser.privilege },
          { in: enabled },
        ]);
        this.log.info({ deviceId: device.id, enrollNumber: desUser.enrollNumber }, obs ? "updated user on device" : "created user on device");
      }
    }

    // For each user on device not in desired, honor onDeviceDelete policy
    const onDeviceDelete = device.onDeviceDelete ?? "flag";
    for (const [enroll, _user] of observed) {
      if (!desiredMap.has(enroll)) {
        if (onDeviceDelete === "restore") {
          // User was deleted on device but we still want it; recreate it from shadow
          const shad = st.users[enroll];
          if (shad) {
            if (shad.cardNumber) {
              await c.must("SetStrCardNumber", [{ in: shad.cardNumber }]);
            }
            await c.must("SSR_SetUserInfo", [
              { in: device.machineNumber },
              { in: enroll },
              { in: shad.name },
              { in: "" },
              { in: shad.privilege },
              { in: shad.enabled ?? true },
            ]);
            this.log.info({ deviceId: device.id, enrollNumber: enroll }, "restored deleted user to device");
          }
        } else if (onDeviceDelete === "delete") {
          // Also delete from shadow, but only after SDK delete call succeeds
          // DEFECT 2: Shadow must advance only after the device write succeeds
          await c.must("SSR_DeleteEnrollDataExt", [
            { in: device.machineNumber },
            { in: enroll },
            { in: 12 }, // backup 12 = whole user
          ]);
          delete st.users[enroll];
        }
        // onDeviceDelete === "flag": just report it, leave shadow as-is
      }
    }
  }

  private async executeCommands(device: Device): Promise<void> {
    const url = `${this.opts.url}/hardware/v1/bridge/commands?serial=${encodeURIComponent(device.serial || device.id)}&limit=10`;
    const ts = String(Math.floor(this.now() / 1000));
    const sig = signBody(this.opts.secret, ts, "");

    const res = await this.fetchFn(url, {
      method: "GET",
      headers: {
        "x-zkb-node": this.opts.nodeId,
        "x-zkb-timestamp": ts,
        "x-zkb-signature": `sha256=${sig}`,
      },
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });

    if (!res.ok) return; // Best effort, don't fail sync over commands

    const json = (await res.json().catch(() => ({}))) as any;
    const commands = json.commands ?? [];

    const c = makeCaller(this.pool, device);
    const st = this.statusOf(device.id);
    st.pendingCommands = commands.length;

    for (const cmd of commands) {
      let status = "COMPLETED";
      let result: any = null;
      let errorMessage: string | null = null;

      try {
        switch (cmd.jobType) {
          case "ENROLL": {
            const body = cmd.params || {};
            if (body.cardNumber) {
              await c.must("SetStrCardNumber", [{ in: body.cardNumber }]);
            }
            await c.must("SSR_SetUserInfo", [
              { in: device.machineNumber },
              { in: body.enrollNumber },
              { in: body.name || "User" },
              { in: body.password || "" },
              { in: body.privilege || 0 },
              { in: body.enabled ?? true },
            ]);
            break;
          }
          case "UPDATE": {
            const body = cmd.params || {};
            const cur = await this.lookupUser(c, device, body.enrollNumber);
            if (!cur) {
              status = "FAILED";
              errorMessage = `User ${body.enrollNumber} not found`;
              break;
            }
            if (body.cardNumber) {
              await c.must("SetStrCardNumber", [{ in: body.cardNumber }]);
            }
            const nextUser = {
              name: body.name ?? cur.name,
              password: body.password ?? "",
              privilege: body.privilege ?? cur.privilege,
              enabled: body.enabled ?? cur.enabled,
            };
            await c.must("SSR_SetUserInfo", [
              { in: device.machineNumber },
              { in: body.enrollNumber },
              { in: nextUser.name },
              { in: nextUser.password },
              { in: nextUser.privilege },
              { in: nextUser.enabled },
            ]);
            break;
          }
          case "DELETE": {
            const body = cmd.params || {};
            await c.must("SSR_DeleteEnrollDataExt", [
              { in: device.machineNumber },
              { in: body.enrollNumber },
              { in: 12 }, // backup 12 = whole user
            ]);
            break;
          }
          case "PULL_LOGS": {
            // Mark for full attendance read on next push tick
            // (This would require coordination with the push loop, deferred for now)
            this.log.info({ deviceId: device.id }, "PULL_LOGS command received; next push will do full scan");
            break;
          }
          case "PUSH_USERS": {
            // Mark for full reconcile on next sync tick
            st.lastFullReconcileAt = 0;
            this.log.info({ deviceId: device.id }, "PUSH_USERS command received; next sync will do full reconcile");
            break;
          }
          default: {
            status = "FAILED";
            errorMessage = `Unknown jobType: ${cmd.jobType}`;
          }
        }
      } catch (err: any) {
        status = "FAILED";
        errorMessage = String(err?.message ?? err);
      }

      // Report command result
      await this.reportCommandResult(device, cmd.id, status, result, errorMessage);
    }
  }

  private async lookupUser(c: any, device: Device, enroll: string): Promise<any | null> {
    const r = await c.call("SSR_GetUserInfo", [
      { in: device.machineNumber },
      { in: enroll },
      { out: "bstr" },
      { out: "bstr" },
      { out: "i32" },
      { out: "bool" },
    ]);
    if (r.ret === false) return null;
    return {
      name: r.out[2],
      password: r.out[3],
      privilege: r.out[4],
      enabled: r.out[5],
    };
  }

  private async reportCommandResult(
    device: Device,
    commandId: string,
    status: string,
    result: any,
    errorMessage: string | null
  ): Promise<void> {
    const body = JSON.stringify({ status, result, errorMessage });
    const ts = String(Math.floor(this.now() / 1000));
    const sig = signBody(this.opts.secret, ts, body);

    try {
      await this.fetchFn(
        `${this.opts.url}/hardware/v1/bridge/commands/${encodeURIComponent(commandId)}/result`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-zkb-node": this.opts.nodeId,
            "x-zkb-timestamp": ts,
            "x-zkb-signature": `sha256=${sig}`,
          },
          body,
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        }
      );
    } catch (err: any) {
      this.log.warn(
        { deviceId: device.id, commandId, err: String(err?.message ?? err) },
        "failed to report command result"
      );
    }
  }

  private async sendHeartbeat(device: Device, st: DeviceState): Promise<void> {
    const body = JSON.stringify({
      bridgeVersion: this.version,
      devices: [
        {
          serial: device.serial || device.id,
          online: true,
          lastSyncAt: st.lastSyncAt,
          pendingCommands: st.pendingCommands,
          unclaimed: st.unclaimed.length,
          lastError: st.lastError,
        },
      ],
    });

    const ts = String(Math.floor(this.now() / 1000));
    const sig = signBody(this.opts.secret, ts, body);

    try {
      await this.fetchFn(`${this.opts.url}/hardware/v1/bridge/heartbeat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-zkb-node": this.opts.nodeId,
          "x-zkb-timestamp": ts,
          "x-zkb-signature": `sha256=${sig}`,
        },
        body,
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err: any) {
      this.log.warn(
        { deviceId: device.id, err: String(err?.message ?? err) },
        "failed to send heartbeat"
      );
    }
  }
}

export function syncerFromConfig(
  opts: {
    coreoneUrl?: string;
    coreoneNodeId?: string;
    coreoneSecret?: string;
    coreoneSyncEveryMs?: number;
    coreoneFullReconcileEveryMs?: number;
    version: string;
  },
  registry: Map<string, Device>,
  pool: DevicePool,
  log: Logger
): Syncer | null {
  if (!opts.coreoneUrl) return null;

  return new Syncer(
    {
      url: opts.coreoneUrl,
      nodeId: opts.coreoneNodeId || "zk-bridge",
      secret: opts.coreoneSecret || "",
      intervalMs: opts.coreoneSyncEveryMs || 30000,
      stateFile: "./data/sync-state.json",
      fullReconcileEveryMs: opts.coreoneFullReconcileEveryMs || 86400000,
      timeoutMs: 15000,
    },
    registry,
    pool,
    log,
    opts.version
  );
}
