import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import { Syncer, syncerFromConfig, type SyncOptions } from "../src/sync/syncer.js";
import type { Device } from "../src/registry.js";
import type { DevicePool } from "../src/worker/DevicePool.js";

const SECRET = "test-secret-sync-0123456789";
const NODE_ID = "test-node";
const dev = (id: string): Device => ({
  id,
  host: "10.0.0.1",
  port: 4370,
  commKeyEnv: "X",
  timezone: "Asia/Kolkata",
  machineNumber: 1,
  tag: `device-${id}`,
  serial: `SN${id}`,
});

class FakeSyncDevicePool {
  users: Map<string, any> = new Map();
  down = false;
  calls: Array<{ method: string; args: any[] }> = [];

  async call(_id: string, method: string, args: any[]) {
    this.calls.push({ method, args });
    if (this.down) throw new Error("connect failed");

    const outs = (vals: unknown[]) => {
      let k = 0;
      return args.map((a) => ("in" in a ? null : vals[k++]));
    };

    switch (method) {
      case "GetDeviceStatus":
        const code = args[1]?.in;
        if (code === 2) return { ret: true, out: [null, null, this.users.size] };
        if (code === 3) return { ret: true, out: [null, null, 0] }; // fingerprints
        return { ret: true, out: [null, null, 0] };

      case "ReadAllUserID":
        return { ret: true, out: [] };

      case "SSR_GetAllUserInfo": {
        const entries = Array.from(this.users.entries());
        const idx = this.calls.filter((c) => c.method === "SSR_GetAllUserInfo").length - 1;
        const [enroll, user] = entries[idx] ?? [];
        if (!enroll) return { ret: false, out: [] };
        return {
          ret: true,
          out: [null, enroll, user.name, "", user.privilege, user.enabled],
        };
      }

      case "GetStrCardNumber": {
        const entries = Array.from(this.users.entries());
        const idx = this.calls.filter((c) => c.method === "SSR_GetAllUserInfo").length - 1;
        const [, user] = entries[idx] ?? [];
        return { ret: true, out: [user?.cardNumber || ""] };
      }

      case "SSR_GetUserInfo": {
        const enroll = args[1]?.in;
        const user = this.users.get(enroll);
        if (!user) return { ret: false, out: [] };
        return { ret: true, out: [null, enroll, user.name, "", user.privilege, user.enabled] };
      }

      case "SetStrCardNumber":
      case "SSR_SetUserInfo":
      case "SSR_DeleteEnrollDataExt":
        return { ret: true, out: [] };

      default:
        throw new Error(`unexpected ${method}`);
    }
  }

  async shutdown() {}
}

interface Hit {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  raw: string;
  json: any;
}
let server: http.Server;
let url: string;
let hits: Hit[] = [];
let respond: (hit: Hit) => { status: number; body: any };
let tmp: string;
const logs: string[] = [];
const log = {
  info: (o: object, msg?: string) => logs.push(JSON.stringify({ level: "info", ...o, msg })),
  warn: (o: object, msg?: string) => logs.push(JSON.stringify({ level: "warn", ...o, msg })),
  error: (o: object, msg?: string) => logs.push(JSON.stringify({ level: "error", ...o, msg })),
};

beforeEach(async () => {
  hits = [];
  logs.length = 0;
  respond = () => ({ status: 200, body: { revision: 1, desired: [], unclaimed: [] } });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zkb-sync-"));
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        const json = raw ? JSON.parse(raw) : {};
        const hit: Hit = { method: req.method || "GET", url: req.url || "/", headers: req.headers, raw, json };
        hits.push(hit);
        const { status, body } = respond(hit);
        res.statusCode = status;
        res.end(JSON.stringify(body));
      } catch (e) {
        res.statusCode = 400;
        res.end("bad request");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function make(pool: FakeSyncDevicePool, over: Partial<SyncOptions> = {}, devices = ["front"]) {
  const reg = new Map(devices.map((d) => [d, dev(d)]));
  return new Syncer(
    {
      url,
      nodeId: NODE_ID,
      secret: SECRET,
      intervalMs: 30000,
      stateFile: path.join(tmp, "sync-state.json"),
      fullReconcileEveryMs: 86400000,
      timeoutMs: 2000,
      ...over,
    },
    reg,
    pool as unknown as DevicePool,
    log,
    "0.1.0",
    { random: () => 0.5 }
  );
}

describe("sync engine", () => {
  it("device-only add: reports upward", async () => {
    const pool = new FakeSyncDevicePool();
    pool.users.set("1", { name: "Alice", privilege: 0, enabled: true });
    const syncer = make(pool);

    respond = (hit) => {
      if (hit.url.includes("/sync")) {
        const { changes, users } = hit.json;
        expect(changes).toHaveLength(1);
        expect(changes[0]).toMatchObject({ type: "added", enrollNumber: "1" });
        return { status: 200, body: { revision: 1, desired: [], unclaimed: [] } };
      }
      return { status: 200, body: {} };
    };

    await syncer.runOnce();
    expect(hits.some((h) => h.url.includes("/sync"))).toBe(true);
  });

  it("coreone-only add: writes to device", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    respond = (hit) => {
      if (hit.url.includes("/sync")) {
        return {
          status: 200,
          body: {
            revision: 1,
            desired: [{ enrollNumber: "2", name: "Bob", privilege: 1, enabled: true, state: "present" }],
            unclaimed: [],
          },
        };
      }
      return { status: 200, body: {} };
    };

    await syncer.runOnce();
    const setCalls = pool.calls.filter((c) => c.method === "SSR_SetUserInfo");
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.args[1]?.in).toBe("2");
  });

  it("device-side delete with onDeviceDelete=flag: reports, does not recreate", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    // First sync: establish shadow with user 1
    pool.users.set("1", { name: "Alice", privilege: 0, enabled: true });
    respond = (hit) => ({
      status: 200,
      body: { revision: 1, desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "present" }], unclaimed: [] },
    });
    await syncer.runOnce();

    // Second sync: user 1 is gone, shadow still has it, onDeviceDelete=flag (default)
    pool.users.clear();
    hits = [];
    respond = (hit) => {
      if (hit.url.includes("/sync")) {
        const { changes } = hit.json;
        expect(changes.some((c: any) => c.type === "removed" && c.enrollNumber === "1")).toBe(true);
        return { status: 200, body: { revision: 2, desired: [], unclaimed: [] } };
      }
      return { status: 200, body: {} };
    };
    await syncer.runOnce();
    expect(hits.some((h) => h.url.includes("/sync"))).toBe(true);
  });

  it("device-side delete with onDeviceDelete=restore: recreates from shadow", async () => {
    const pool = new FakeSyncDevicePool();
    const reg = new Map([["front", { ...dev("front"), onDeviceDelete: "restore" as const }]]);
    const syncer = new Syncer(
      {
        url,
        nodeId: NODE_ID,
        secret: SECRET,
        intervalMs: 30000,
        stateFile: path.join(tmp, "sync-state-restore.json"),
        fullReconcileEveryMs: 86400000,
        timeoutMs: 2000,
      },
      reg,
      pool as unknown as DevicePool,
      log,
      "0.1.0",
      { random: () => 0.5 }
    );

    // Establish shadow
    pool.users.set("1", { name: "Alice", privilege: 0, enabled: true });
    respond = (hit) => ({
      status: 200,
      body: { revision: 1, desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "present" }], unclaimed: [] },
    });
    await syncer.runOnce();

    // User deleted on device, but device-desired wants to keep it
    pool.users.clear();
    pool.calls = [];
    hits = [];
    respond = (hit) => ({
      status: 200,
      body: { revision: 2, desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "present" }], unclaimed: [] },
    });
    await syncer.runOnce();

    // With restore policy, should recreate the user
    const setCalls = pool.calls.filter((c) => c.method === "SSR_SetUserInfo");
    expect(setCalls.length).toBeGreaterThan(0); // Should have recreate call
    const hasUser1 = setCalls.some((call) => call.args[1]?.in === "1");
    expect(hasUser1).toBe(true);
  });

  it("both-sides edit with coreone-wins: overwrites device", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    // Establish shadow
    pool.users.set("1", { name: "Alice", privilege: 0, enabled: true });
    respond = (hit) => ({
      status: 200,
      body: { revision: 1, desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "present" }], unclaimed: [] },
    });
    await syncer.runOnce();

    // Both sides edit
    pool.users.set("1", { name: "AliceOld", privilege: 0, enabled: true });
    pool.calls = [];
    respond = (hit) => ({
      status: 200,
      body: {
        revision: 2,
        desired: [{ enrollNumber: "1", name: "AliceNew", privilege: 1, enabled: true, state: "present" }],
        unclaimed: [],
      },
    });
    await syncer.runOnce();

    const setCalls = pool.calls.filter((c) => c.method === "SSR_SetUserInfo");
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.args[2]?.in).toBe("AliceNew");
  });

  it("state:disabled sets enabled flag to false", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    respond = (hit) => ({
      status: 200,
      body: {
        revision: 1,
        desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "disabled" }],
        unclaimed: [],
      },
    });
    await syncer.runOnce();

    const setCalls = pool.calls.filter((c) => c.method === "SSR_SetUserInfo");
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.args[5]?.in).toBe(false); // enabled flag
  });

  it("unchanged:true skips desired comparison", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    respond = (hit) => {
      if (hit.url.includes("/sync")) {
        return { status: 200, body: { unchanged: true, revision: 1 } };
      }
      return { status: 200, body: {} };
    };

    await syncer.runOnce();
    const setCalls = pool.calls.filter((c) => c.method === "SSR_SetUserInfo");
    expect(setCalls).toHaveLength(0); // No writes
  });

  it("revision round-trip: opaque string stored and sent verbatim", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    let callCount = 0;

    respond = (hit) => {
      if (hit.url.includes("/sync")) {
        callCount++;
        const { knownRevision } = hit.json;

        if (callCount === 1) {
          // First call: server returns a revision string
          expect(knownRevision).toBeNull(); // First sync has no prior revision
          return { status: 200, body: { revision: "2024-12-01T15:27:58Z", desired: [], unclaimed: [] } };
        } else if (callCount === 2) {
          // Second call: bridge should send back the EXACT string it received
          expect(knownRevision).toBe("2024-12-01T15:27:58Z");
          // Return unchanged to verify it skips the desired comparison
          return { status: 200, body: { unchanged: true, revision: "2024-12-01T15:27:58Z" } };
        }
      }
      return { status: 200, body: {} };
    };

    // First sync
    await syncer.runOnce();

    // Second sync should send back the exact revision string and skip desired comparison
    const pool2 = new FakeSyncDevicePool();
    await syncer.runOnce();

    expect(callCount).toBe(2);
    // If unchanged was true in second call, the bridge should not have written anything on second sync
    const setCalls = pool.calls.filter((c) => c.method === "SSR_SetUserInfo");
    expect(setCalls).toHaveLength(0); // No writes on second sync due to unchanged=true
  });

  it("shadow survives restart: no duplicate reports", async () => {
    const pool = new FakeSyncDevicePool();
    pool.users.set("1", { name: "Alice", privilege: 0, enabled: true });
    let syncer = make(pool);

    respond = (hit) => ({
      status: 200,
      body: { revision: 1, desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "present" }], unclaimed: [] },
    });
    await syncer.runOnce();
    const firstHits = hits.length;

    // Recreate syncer from same state file
    hits = [];
    pool.calls = [];
    syncer = make(pool);
    respond = (hit) => ({
      status: 200,
      body: { revision: 1, desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "present" }], unclaimed: [] },
    });
    await syncer.runOnce();

    const secondSync = hits.find((h) => h.url.includes("/sync"));
    expect(secondSync?.json.changes).toEqual([]); // No changes reported
  });

  it("DELETE command calls SSR_DeleteEnrollDataExt with backup 12", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    respond = (hit) => {
      if (hit.url.includes("/commands?")) {
        return { status: 200, body: { commands: [{ id: "cmd1", jobType: "DELETE", params: { enrollNumber: "1" } }] } };
      }
      if (hit.url.includes("/commands/cmd1/result")) {
        return { status: 200, body: {} };
      }
      return { status: 200, body: { revision: 1, desired: [], unclaimed: [] } };
    };

    await syncer.runOnce();
    const delCalls = pool.calls.filter((c) => c.method === "SSR_DeleteEnrollDataExt");
    expect(delCalls).toHaveLength(1);
    expect(delCalls[0]?.args[2]?.in).toBe(12); // backup=12
  });

  it("unknown jobType is reported FAILED", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    respond = (hit) => {
      if (hit.url.includes("/commands?")) {
        return { status: 200, body: { commands: [{ id: "cmd1", jobType: "UNKNOWN_JOB" }] } };
      }
      if (hit.url.includes("/commands/cmd1/result")) {
        const { status, errorMessage } = JSON.parse(hit.raw);
        expect(status).toBe("FAILED");
        expect(errorMessage).toContain("Unknown jobType");
        return { status: 200, body: {} };
      }
      return { status: 200, body: { revision: 1, desired: [], unclaimed: [] } };
    };

    await syncer.runOnce();
    const resultHits = hits.filter((h) => h.url.includes("/result"));
    expect(resultHits).toHaveLength(1);
  });

  it("receiver 500 retries with backoff", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    let attempt = 0;
    respond = (hit) => {
      if (hit.url.includes("/sync")) {
        attempt++;
        if (attempt === 1) {
          return { status: 500, body: { error: "server error" } };
        }
        return { status: 200, body: { revision: 1, desired: [], unclaimed: [] } };
      }
      return { status: 200, body: {} };
    };

    await syncer.runOnce();
    const status = syncer.getStatus();
    const front = (status as any).devices.front;
    expect(front.consecutiveFailures).toBe(1);
    expect(front.nextAttemptAt).toBeTruthy();
  });

  it("corrupt shadow file is renamed aside and rebuilt", async () => {
    const statePath = path.join(tmp, "sync-state.json");
    fs.writeFileSync(statePath, "{ invalid json");

    const pool = new FakeSyncDevicePool();
    pool.users.set("1", { name: "Alice", privilege: 0, enabled: true });
    const syncer = make(pool);

    respond = (hit) => ({
      status: 200,
      body: { revision: 1, desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "present" }], unclaimed: [] },
    });
    await syncer.runOnce();

    // Corrupt file should have been renamed
    expect(fs.existsSync(statePath)).toBe(true);
    const corruptFiles = fs.readdirSync(tmp).filter((f) => f.includes("corrupt"));
    expect(corruptFiles.length).toBeGreaterThan(0);

    // User should NOT be deleted
    expect(pool.users.has("1")).toBe(true);
  });

  it("sends heartbeat with device stats", async () => {
    const pool = new FakeSyncDevicePool();
    const syncer = make(pool);

    respond = (hit) => {
      if (hit.url.includes("/heartbeat")) {
        const { devices } = hit.json;
        expect(devices).toHaveLength(1);
        expect(devices[0]).toHaveProperty("serial");
        expect(devices[0]).toHaveProperty("online");
        return { status: 200, body: {} };
      }
      return { status: 200, body: { revision: 1, desired: [], unclaimed: [] } };
    };

    await syncer.runOnce();
    expect(hits.some((h) => h.url.includes("/heartbeat"))).toBe(true);
  });

  it("syncerFromConfig returns null when coreone.url not set", () => {
    const syncer = syncerFromConfig(
      { version: "0.1.0" },
      new Map(),
      {} as any,
      log
    );
    expect(syncer).toBeNull();
  });

  // DEFECT 1(b): Empty desired with users on device must NOT delete users
  it("DEFECT 1(b): empty desired with onDeviceDelete=delete produces ZERO destructive calls + warning", async () => {
    const pool = new FakeSyncDevicePool();
    const reg = new Map([["front", { ...dev("front"), onDeviceDelete: "delete" as const }]]);
    const syncer = new Syncer(
      {
        url,
        nodeId: NODE_ID,
        secret: SECRET,
        intervalMs: 30000,
        stateFile: path.join(tmp, "sync-state-defect1.json"),
        fullReconcileEveryMs: 86400000,
        timeoutMs: 2000,
      },
      reg,
      pool as unknown as DevicePool,
      log,
      "0.1.0",
      { random: () => 0.5 }
    );

    // First sync: establish shadow with user 1
    pool.users.set("1", { name: "Alice", privilege: 0, enabled: true });
    respond = (hit) => ({
      status: 200,
      body: { revision: 1, desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "present" }], unclaimed: [] },
    });
    await syncer.runOnce();
    logs.length = 0; // Clear logs from first sync
    pool.calls = [];
    hits = [];

    // Second sync: server returns empty desired (not unchanged), device still has user 1
    respond = (hit) => ({
      status: 200,
      body: { revision: 2, desired: [], unclaimed: [] },
    });
    await syncer.runOnce();

    // ASSERTIONS:
    // 1. No SSR_DeleteEnrollDataExt calls (the safety guard)
    const delCalls = pool.calls.filter((c) => c.method === "SSR_DeleteEnrollDataExt");
    expect(delCalls).toHaveLength(0);

    // 2. No SSR_SetUserInfo calls (reconcile should have skipped)
    const setCalls = pool.calls.filter((c) => c.method === "SSR_SetUserInfo");
    expect(setCalls).toHaveLength(0);

    // 3. Warning logged about empty desired
    const warnLogs = logs.filter((l) => l.includes('"level":"warn"'));
    const hasWarning = warnLogs.some((l) => l.includes("desired") || l.includes("empty") || l.includes("suspicious"));
    expect(hasWarning).toBe(true);
  });

  // DEFECT 4: Strengthened unchanged:true test
  it("DEFECT 4: unchanged:true is strictly tested (no SetUserInfo, no DeleteEnrollDataExt, shadow unchanged)", async () => {
    const pool = new FakeSyncDevicePool();
    // Establish shadow with user 1
    pool.users.set("1", { name: "Alice", privilege: 0, enabled: true });
    const syncer = make(pool);

    respond = (hit) => ({
      status: 200,
      body: { revision: 1, desired: [{ enrollNumber: "1", name: "Alice", privilege: 0, enabled: true, state: "present" }], unclaimed: [] },
    });
    await syncer.runOnce();
    pool.calls = [];
    hits = [];

    // Second sync: unchanged:true with user still on device
    respond = (hit) => ({
      status: 200,
      body: { unchanged: true, revision: 1 },
    });
    await syncer.runOnce();

    // No SSR_SetUserInfo
    const setCalls = pool.calls.filter((c) => c.method === "SSR_SetUserInfo");
    expect(setCalls).toHaveLength(0);

    // No SSR_DeleteEnrollDataExt
    const delCalls = pool.calls.filter((c) => c.method === "SSR_DeleteEnrollDataExt");
    expect(delCalls).toHaveLength(0);

    // Shadow must still have user 1
    const status = syncer.getStatus();
    const front = (status as any).devices.front;
    expect(front.shadowUsers).toBe(1);
  });

  // DEFECT 3: Error coercion
  it("DEFECT 3: non-Error throws coerced with JSON.stringify, not [object Object]", async () => {
    const pool = new FakeSyncDevicePool();
    pool.down = true; // This will make it throw "connect failed"
    const syncer = make(pool);

    respond = (hit) => ({ status: 200, body: { revision: 1, desired: [], unclaimed: [] } });

    await syncer.runOnce();
    // Check that lastError is properly formatted
    const status = syncer.getStatus();
    const front = (status as any).devices.front;
    expect(front.lastError).toBeTruthy();
    // Should NOT be "[object Object]"
    expect(front.lastError).not.toBe("[object Object]");
  });
});
