import { describe, it, expect, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { DevicePool } from "../src/worker/DevicePool.js";
import { DeviceUnreachableError, RequestTimeoutError } from "../src/errors.js";

const worker = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-worker.mjs");
const log = path.join(os.tmpdir(), `zkb-pool-${process.pid}.jsonl`);
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
let pool: DevicePool;
afterEach(async () => { await pool?.shutdown(); fs.rmSync(log, { force: true }); });

const mk = (host: string, env: Record<string, string> = {}, timeout = 2000, idle = 60000) =>
  (pool = new DevicePool("node", [worker], () => ({ FAKE_LOG: log, ...env }), 5, idle, timeout, () => [{ in: host }, { in: 4370 }]));

describe("pool connect + failure handling", () => {
  it("connects with host/port from the registry before the first call", async () => {
    mk("10.0.0.5");
    await pool.call("d", "GetSerialNumber", [{ out: "bstr" }]);
    const c = calls();
    expect(c[0]).toMatchObject({ method: "Connect_Net", args: [{ in: "10.0.0.5" }, { in: 4370 }] });
    expect(c[1].method).toBe("GetSerialNumber");
  });

  it("connects once per worker, not per call", async () => {
    mk("10.0.0.5");
    for (let i = 0; i < 3; i++) await pool.call("d", "GetSerialNumber", [{ out: "bstr" }]);
    expect(calls().filter((x) => x.method === "Connect_Net")).toHaveLength(1);
  });

  it("unreachable device -> 502 for the call and everything queued behind it", async () => {
    mk("unreachable");
    const rs = await Promise.allSettled([1, 2, 3].map(() => pool.call("d", "GetSerialNumber", [{ out: "bstr" }])));
    for (const r of rs) {
      expect(r.status).toBe("rejected");
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(DeviceUnreachableError);
    }
  });

  it("a timed-out call kills the worker; the next call gets a fresh one and succeeds", async () => {
    // the marker makes only the first worker slow
    const marker = path.join(os.tmpdir(), `zkb-slow-${process.pid}`);
    fs.writeFileSync(marker, "x");
    pool = new DevicePool("node", [worker], () => ({ FAKE_LOG: log, FAKE_DELAY_MS: fs.existsSync(marker) ? "400" : "0", FAKE_SLOW_METHOD: "GetSerialNumber" }), 5, 60000, 150, () => [{ in: "10.0.0.5" }, { in: 4370 }]);
    await expect(pool.call("d", "GetSerialNumber", [{ out: "bstr" }])).rejects.toBeInstanceOf(RequestTimeoutError);
    fs.rmSync(marker);
    const r = await pool.call("d", "GetSerialNumber", [{ out: "bstr" }]);
    expect(r.out[0]).toBe("FAKE123");
    expect(new Set(calls().map((c) => c.pid)).size).toBeGreaterThanOrEqual(2);
  });

  it("idle shutdown sends Disconnect first", async () => {
    mk("10.0.0.5", {}, 2000, 150);
    await pool.call("d", "GetSerialNumber", [{ out: "bstr" }]);
    await new Promise((r) => setTimeout(r, 600));
    expect(calls().map((c) => c.method)).toContain("Disconnect");
  });
});
