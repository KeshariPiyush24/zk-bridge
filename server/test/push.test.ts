import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import type { AddressInfo } from "net";
import { Pusher, signBody, eventId, PUSH_SCHEMA, type PushOptions } from "../src/push/pusher.js";
import { loadConfig } from "../src/config.js";
import type { Device } from "../src/registry.js";
import type { DevicePool } from "../src/worker/DevicePool.js";

const SECRET = "test-secret-0123456789";
const SERIAL = "EUF0000000001";
const dev = (id: string): Device => ({ id, host: "10.0.0.1", port: 4370, commKeyEnv: "X", timezone: "Asia/Kolkata", machineNumber: 1 });

type Row = [string, number, number, number, number, number, number, number, number, number]; // enroll, verify, inout, y, mo, d, h, mi, s, workcode
/** In-memory SDK for the calls the pusher makes. Mutable so tests can add punches between cycles. */
class FakeDevicePool {
  rows: Row[] = [];
  down = false;
  reads = 0;
  cursor = 0;
  clock = { y: 2026, mo: 11, d: 30, h: 20, mi: 0, s: 0 };
  async call(_id: string, method: string, args: any[]) {
    if (this.down) throw new Error("connect failed");
    const outs = (vals: unknown[]) => {
      let k = 0;
      return args.map((a) => ("out" in a ? vals[k++] : null));
    };
    switch (method) {
      case "GetDeviceStatus":
        return { ret: true, out: [null, null, this.rows.length] };
      case "GetSerialNumber":
        return { ret: true, out: [null, SERIAL] };
      case "GetDeviceTime":
        return { ret: true, out: [null, ...Object.values(this.clock)] };
      case "ReadGeneralLogData":
        this.reads++;
        this.cursor = 0;
        return { ret: true, out: [] };
      case "SSR_GetGeneralLogData": {
        const r = this.rows[this.cursor++];
        if (!r) return { ret: false, out: [] };
        // out layout: [machine(in)=null, enroll, verify, inout, y, mo, d, h, mi, s, workcode]
        return { ret: true, out: [null, r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9]] };
      }
      default:
        void outs;
        throw new Error(`unexpected ${method}`);
    }
  }
  async shutdown() {}
}
const row = (enroll: string, h: number, mi: number, s: number, d = 30): Row => [enroll, 1, 255, 2026, 11, d, h, mi, s, 0];

interface Hit { headers: http.IncomingHttpHeaders; raw: string; json: any; sigOk: boolean }
let server: http.Server;
let url: string;
let hits: Hit[];
let respond: (hit: Hit) => number;
let tmp: string;
const logs: string[] = [];
const log = { info: (o: object) => logs.push(JSON.stringify(o)), warn: (o: object) => logs.push(JSON.stringify(o)), error: (o: object) => logs.push(JSON.stringify(o)) };

beforeEach(async () => {
  hits = [];
  logs.length = 0;
  respond = () => 200;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zkb-push-"));
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const ts = String(req.headers["x-zkb-timestamp"]);
      const expected = `sha256=${crypto.createHmac("sha256", SECRET).update(`${ts}.${raw}`).digest("hex")}`;
      const hit: Hit = { headers: req.headers, raw, json: JSON.parse(raw), sigOk: req.headers["x-zkb-signature"] === expected };
      hits.push(hit);
      res.statusCode = respond(hit);
      res.end(res.statusCode < 300 ? "{}" : "nope");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});
afterEach(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function make(pool: FakeDevicePool, over: Partial<PushOptions> = {}, deps: ConstructorParameters<typeof Pusher>[4] = {}, devices = ["front"]) {
  const reg = new Map(devices.map((d) => [d, dev(d)]));
  return new Pusher(
    { url, secret: SECRET, intervalMs: 30000, batchSize: 200, stateFile: path.join(tmp, "state.json"), initial: "all", deviceIds: null, fullScanMs: 600000, timeoutMs: 2000, ...over },
    reg,
    pool as unknown as DevicePool,
    log,
    { random: () => 0.5, ...deps }
  );
}

describe("signing and ids", () => {
  it("signBody is HMAC-SHA256 over `${ts}.${body}`", () => {
    const expected = crypto.createHmac("sha256", "k").update("123.{\"a\":1}").digest("hex");
    expect(signBody("k", "123", '{"a":1}')).toBe(expected);
  });
  it("eventId is stable and sensitive to every identity field", () => {
    const p = { at: 0, enrollNumber: "1", timestamp: "2026-11-30T18:03:13+05:30", verifyMode: 1, inOutMode: 255, workCode: 0 };
    expect(eventId("S", p)).toBe(eventId("S", { ...p }));
    expect(eventId("S", p)).toMatch(/^[0-9a-f]{32}$/);
    for (const change of [{ enrollNumber: "2" }, { timestamp: "2026-11-30T18:03:14+05:30" }, { verifyMode: 15 }, { inOutMode: 0 }]) {
      expect(eventId("S", { ...p, ...change })).not.toBe(eventId("S", p));
    }
    expect(eventId("S2", p)).not.toBe(eventId("S", p));
  });
});

describe("pusher", () => {
  it("initial=all: sends everything oldest-first with a valid signature and the documented payload", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("2", 18, 3, 0), row("1", 18, 3, 13), row("3", 18, 7, 20)];
    await make(pool).runOnce();
    expect(hits).toHaveLength(1);
    const h = hits[0]!;
    expect(h.sigOk).toBe(true);
    expect(h.headers["content-type"]).toBe("application/json");
    expect(Math.abs(Number(h.headers["x-zkb-timestamp"]) - Date.now() / 1000)).toBeLessThan(5);
    expect(h.json).toMatchObject({ schema: PUSH_SCHEMA, deviceId: "front", deviceSerial: SERIAL });
    expect(h.json.records.map((r: any) => r.timestamp)).toEqual(["2026-11-30T18:03:00+05:30", "2026-11-30T18:03:13+05:30", "2026-11-30T18:07:20+05:30"]);
    expect(h.json.records[0]).toEqual({
      eventId: eventId(SERIAL, { at: 0, enrollNumber: "2", timestamp: "2026-11-30T18:03:00+05:30", verifyMode: 1, inOutMode: 255, workCode: 0 }),
      enrollNumber: "2", timestamp: "2026-11-30T18:03:00+05:30", verifyMode: 1, inOutMode: 255, workCode: 0,
    });
  });

  it("a tampered body fails the receiver's signature check", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0)];
    await make(pool).runOnce();
    const h = hits[0]!;
    const forged = `sha256=${crypto.createHmac("sha256", SECRET).update(`${h.headers["x-zkb-timestamp"]}.${h.raw.replace('"1"', '"9"')}`).digest("hex")}`;
    expect(forged).not.toBe(h.headers["x-zkb-signature"]);
  });

  it("nothing new => no POST and no table read (cheap count check only)", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0)];
    const p = make(pool);
    await p.runOnce();
    const readsAfterFirst = pool.reads;
    await p.runOnce();
    await p.runOnce();
    expect(hits).toHaveLength(1);
    expect(pool.reads).toBe(readsAfterFirst);
  });

  it("a new punch is pushed exactly once; earlier ones are not re-sent", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0), row("2", 9, 1, 0)];
    const p = make(pool);
    await p.runOnce();
    pool.rows.push(row("3", 9, 2, 0));
    await p.runOnce();
    await p.runOnce();
    expect(hits).toHaveLength(2);
    expect(hits[1]!.json.records.map((r: any) => r.enrollNumber)).toEqual(["3"]);
  });

  it("splits into batches of batchSize, in order, persisting progress", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [1, 2, 3, 4, 5].map((n) => row(String(n), 9, n, 0));
    await make(pool, { batchSize: 2 }).runOnce();
    expect(hits.map((h) => h.json.records.map((r: any) => r.enrollNumber))).toEqual([["1", "2"], ["3", "4"], ["5"]]);
    const st = JSON.parse(fs.readFileSync(path.join(tmp, "state.json"), "utf8"));
    expect(st.devices.front.lastCount).toBe(5);
  });

  it("receiver 5xx: nothing is acknowledged, then the retry delivers everything exactly once", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0), row("2", 9, 1, 0)];
    let t = 1_000_000;
    const p = make(pool, {}, { now: () => t });
    respond = () => 503;
    await p.runOnce();
    let s = p.getStatus().devices[0]!;
    expect(s.consecutiveFailures).toBe(1);
    expect(s.lastError).toContain("503");
    expect(s.watermark).toBeNull();
    // inside the backoff window: not even attempted
    await p.runOnce();
    expect(hits).toHaveLength(1);
    t += 6_000;
    respond = () => 200;
    await p.runOnce();
    expect(hits).toHaveLength(2);
    expect(hits[1]!.json.records).toHaveLength(2);
    s = p.getStatus().devices[0]!;
    expect(s.consecutiveFailures).toBe(0);
    expect(s.lastError).toBeNull();
    t += 6_000;
    await p.runOnce();
    expect(hits).toHaveLength(2);
  });

  it("failure mid-way: acknowledged batches are not re-sent, the rest is", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [1, 2, 3, 4].map((n) => row(String(n), 9, n, 0));
    let t = 5_000_000;
    const p = make(pool, { batchSize: 2 }, { now: () => t });
    let n = 0;
    respond = () => (++n === 2 ? 500 : 200);
    await p.runOnce(); // batch 1 ok, batch 2 fails
    t += 10_000;
    await p.runOnce();
    expect(hits.map((h) => h.json.records.map((r: any) => r.enrollNumber))).toEqual([["1", "2"], ["3", "4"], ["3", "4"]]);
  });

  it("4xx is reported as permanent but never advances and keeps retrying with backoff", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0)];
    let t = 9_000_000;
    const p = make(pool, {}, { now: () => t, random: () => 0.5 });
    respond = () => 401;
    await p.runOnce();
    expect(p.getStatus().devices[0]!.lastError).toContain("401");
    expect(logs.join("\n")).toContain('"permanent":true');
    t += 4_000; // 5s base, jitter 0.5 => exactly 5s: still blocked at 4s
    await p.runOnce();
    expect(hits).toHaveLength(1);
    t += 2_000;
    await p.runOnce();
    expect(hits).toHaveLength(2);
    expect(p.getStatus().devices[0]!.consecutiveFailures).toBe(2);
  });

  it("backoff grows and is capped at 5 minutes", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0)];
    let t = 1;
    const p = make(pool, {}, { now: () => t, random: () => 0.5 });
    respond = () => 500;
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      await p.runOnce();
      const s = p.getStatus().devices[0]!;
      waits.push(Date.parse(s.nextAttemptAt!) - t);
      t = Date.parse(s.nextAttemptAt!);
    }
    expect(waits.slice(0, 4)).toEqual([5000, 10000, 20000, 40000]);
    expect(Math.max(...waits)).toBe(300000);
  });

  it("initial=now: history is skipped, only punches after the device's clock are pushed", async () => {
    const pool = new FakeDevicePool();
    pool.clock = { y: 2026, mo: 11, d: 30, h: 20, mi: 0, s: 0 };
    pool.rows = [row("1", 18, 0, 0), row("2", 19, 59, 59)];
    const p = make(pool, { initial: "now" });
    await p.runOnce();
    expect(hits).toHaveLength(0);
    pool.rows.push(row("3", 20, 0, 5));
    await p.runOnce();
    expect(hits).toHaveLength(1);
    expect(hits[0]!.json.records.map((r: any) => r.enrollNumber)).toEqual(["3"]);
  });

  it("initial=<ISO>: starts at that instant (inclusive)", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 18, 0, 0), row("2", 18, 30, 0), row("3", 19, 0, 0)];
    await make(pool, { initial: "2026-11-30T18:30:00+05:30" }).runOnce();
    expect(hits[0]!.json.records.map((r: any) => r.enrollNumber)).toEqual(["2", "3"]);
  });

  it("two people punching in the same second: the late one is still pushed, the early one is not repeated", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0)];
    const p = make(pool);
    await p.runOnce();
    pool.rows.push(row("2", 9, 0, 0)); // same second as the acknowledged watermark
    await p.runOnce();
    expect(hits).toHaveLength(2);
    expect(hits[1]!.json.records.map((r: any) => r.enrollNumber)).toEqual(["2"]);
  });

  it("same-second punches pushed in different cycles are never re-sent by a later full scan", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0)];
    let t = 200_000_000;
    const p = make(pool, { fullScanMs: 60_000 }, { now: () => t });
    await p.runOnce();
    pool.rows.push(row("2", 9, 0, 0));
    await p.runOnce();
    t += 61_000;
    await p.runOnce(); // forced full scan: both punches are still on the device
    expect(hits.map((h) => h.json.records.map((r: any) => r.enrollNumber))).toEqual([["1"], ["2"]]);
  });

  it("restart: a new Pusher on the same state file does not re-send", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0), row("2", 9, 1, 0)];
    await make(pool).runOnce();
    const p2 = make(pool);
    await p2.runOnce();
    pool.rows.push(row("3", 9, 2, 0));
    await p2.runOnce();
    expect(hits).toHaveLength(2);
    expect(hits[1]!.json.records.map((r: any) => r.enrollNumber)).toEqual(["3"]);
  });

  it("a corrupt state file is kept aside and the pusher starts fresh instead of crashing", async () => {
    fs.writeFileSync(path.join(tmp, "state.json"), "{not json");
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0)];
    await make(pool).runOnce();
    expect(hits).toHaveLength(1);
    expect(fs.readdirSync(tmp).some((f) => f.startsWith("state.json.corrupt-"))).toBe(true);
  });

  it("the periodic full scan catches a change the count alone would miss", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0), row("2", 9, 1, 0)];
    let t = 100_000_000;
    const p = make(pool, { fullScanMs: 60_000 }, { now: () => t });
    await p.runOnce();
    pool.rows = [row("1", 9, 0, 0), row("9", 9, 5, 0)]; // same count, different content
    await p.runOnce();
    expect(hits).toHaveLength(1);
    t += 61_000;
    await p.runOnce();
    expect(hits).toHaveLength(2);
    expect(hits[1]!.json.records.map((r: any) => r.enrollNumber)).toEqual(["9"]);
  });

  it("device unreachable: recorded, other devices still sync, recovers after", async () => {
    const good = new FakeDevicePool();
    good.rows = [row("1", 9, 0, 0)];
    const bad = new FakeDevicePool();
    bad.down = true;
    bad.rows = [row("7", 9, 0, 0)];
    const router = { call: (id: string, m: string, a: any[]) => (id === "bad" ? bad : good).call(id, m, a) } as unknown as DevicePool;
    let t = 3_000_000;
    const reg = new Map([["good", dev("good")], ["bad", dev("bad")]]);
    const p = new Pusher({ url, secret: SECRET, intervalMs: 30000, batchSize: 200, stateFile: path.join(tmp, "state.json"), initial: "all", deviceIds: null, fullScanMs: 600000, timeoutMs: 2000 }, reg, router, log, { now: () => t, random: () => 0.5 });
    await p.runOnce();
    const st = Object.fromEntries(p.getStatus().devices.map((d) => [d.deviceId, d]));
    expect(st.good!.lastError).toBeNull();
    expect(st.bad!.lastError).toContain("connect failed");
    expect(hits.map((h) => h.json.deviceId)).toEqual(["good"]);
    bad.down = false;
    t += 6_000;
    await p.runOnce();
    expect(hits.map((h) => h.json.deviceId)).toEqual(["good", "bad"]);
  });

  it("the secret never appears in status or logs", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0)];
    respond = () => 500;
    const p = make(pool);
    await p.runOnce();
    expect(JSON.stringify(p.getStatus())).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  it("rejects a device filter that names an unknown device", () => {
    expect(() => make(new FakeDevicePool(), { deviceIds: ["nope"] })).toThrow(/unknown device/);
  });

  it("start/stop: runs on a timer and stop() waits for the in-flight cycle", async () => {
    const pool = new FakeDevicePool();
    pool.rows = [row("1", 9, 0, 0)];
    const p = make(pool, { intervalMs: 1000 });
    p.start();
    await new Promise((r) => setTimeout(r, 1500));
    await p.stop();
    expect(hits).toHaveLength(1);
    const n = hits.length;
    await new Promise((r) => setTimeout(r, 1200));
    expect(hits).toHaveLength(n);
  });
});

describe("push config", () => {
  const base = { ZKB_API_KEYS: "[]" };
  const load = (env: Record<string, string>) => {
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith("ZKB_")) delete process.env[k];
    Object.assign(process.env, base, env);
    try {
      return loadConfig();
    } finally {
      for (const k of Object.keys(process.env)) if (k.startsWith("ZKB_")) delete process.env[k];
      Object.assign(process.env, saved);
    }
  };
  it("is off by default and empty KEY= means unset", () => {
    const c = load({ ZKB_PUSH_URL: "", ZKB_PUSH_DEVICES: "", ZKB_PUSH_SECRET: "" });
    expect(c.ZKB_PUSH_URL).toBeUndefined();
    expect(c.ZKB_PUSH_INTERVAL_MS).toBe(30000);
    expect(c.ZKB_PUSH_INITIAL).toBe("now");
  });
  it("requires a secret of 16+ chars and https (except localhost)", () => {
    expect(() => load({ ZKB_PUSH_URL: "https://x.example/h" })).toThrow(/ZKB_PUSH_SECRET/);
    expect(() => load({ ZKB_PUSH_URL: "https://x.example/h", ZKB_PUSH_SECRET: "short" })).toThrow();
    expect(() => load({ ZKB_PUSH_URL: "http://x.example/h", ZKB_PUSH_SECRET: SECRET })).toThrow(/https/);
    expect(load({ ZKB_PUSH_URL: "http://127.0.0.1:9/h", ZKB_PUSH_SECRET: SECRET }).ZKB_PUSH_URL).toBeDefined();
    expect(load({ ZKB_PUSH_URL: "https://x.example/h", ZKB_PUSH_SECRET: SECRET }).ZKB_PUSH_URL).toBeDefined();
  });
  it("validates ZKB_PUSH_INITIAL", () => {
    expect(load({ ZKB_PUSH_INITIAL: "all" }).ZKB_PUSH_INITIAL).toBe("all");
    expect(load({ ZKB_PUSH_INITIAL: "2026-11-30T00:00:00+05:30" }).ZKB_PUSH_INITIAL).toContain("2026");
    expect(() => load({ ZKB_PUSH_INITIAL: "yesterday" })).toThrow();
    expect(() => load({ ZKB_PUSH_INITIAL: "2026-11-30T00:00:00" })).toThrow();
  });
});
