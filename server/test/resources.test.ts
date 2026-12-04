import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { buildServer } from "../src/server.js";
import { DevicePool } from "../src/worker/DevicePool.js";
import { loadConfig } from "../src/config.js";
import { routes } from "../src/routes/resources.js";
import { tzOffsetMinutes, wallToIso, wallToInstant } from "../src/time.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const SECRET = "s3cr3t-comm-key";
const logFile = path.join(os.tmpdir(), `zkb-fake-${process.pid}.jsonl`);
const H = (key: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${key}`, ...extra });
const readCalls = () =>
  fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

describe("time helpers", () => {
  it("offsets", () => {
    const t = Date.UTC(2026, 10, 30, 12);
    expect(tzOffsetMinutes(t, "Asia/Kolkata")).toBe(330);
    expect(tzOffsetMinutes(t, "America/New_York")).toBe(-300);
    expect(tzOffsetMinutes(Date.UTC(2026, 6, 1), "America/New_York")).toBe(-240);
  });
  it("wallToIso / wallToInstant", () => {
    const w = { y: 2026, mo: 11, d: 30, h: 18, mi: 3, s: 0 };
    expect(wallToIso(w, "Asia/Kolkata")).toBe("2026-11-30T18:03:00+05:30");
    expect(wallToIso(w, "UTC")).toBe("2026-11-30T18:03:00+00:00");
    expect(wallToIso({ ...w, mo: 7 }, "America/New_York")).toBe("2026-07-30T18:03:00-04:00");
    expect(new Date(wallToInstant(w, "Asia/Kolkata")).toISOString()).toBe("2026-11-30T12:33:00.000Z");
  });
});

describe("device resource routes (fake worker)", () => {
  let app: any;
  const logs: string[] = [];

  async function boot(env: Record<string, string> = {}) {
    // FAKE_* knobs are inherited by spawned workers: never leak one test's knobs into the next
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
    Object.assign(process.env, {
      ZKB_KEY_FRONT: SECRET,
      ZKB_API_KEYS: JSON.stringify([
        { name: "r", key: "read-key", scopes: ["read"] },
        { name: "w", key: "write-key", scopes: ["read", "write"] },
        { name: "a", key: "admin-key", scopes: ["read", "write", "admin"] },
      ]),
      ZKB_ALLOW_DESTRUCTIVE: "false",
      ZKB_WORKER_CMD: `node "${path.join(dir, "fake-worker.mjs")}"`,
      ZKB_LOG_LEVEL: "info",
      FAKE_LOG: logFile,
      ...env,
    });
    const config = loadConfig();
    const registry = new Map([
      ["front", { id: "front", host: "127.0.0.1", port: 4370, commKeyEnv: "ZKB_KEY_FRONT", timezone: "Asia/Kolkata", machineNumber: 1 }],
    ]);
    const pool = new DevicePool(
      "node",
      [path.join(dir, "fake-worker.mjs")],
      // hand every FAKE_* knob in the environment to the spawned worker, so a test just passes it in `env`
      () => ({
        ZKPWD: SECRET,
        FAKE_LOG: logFile,
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("FAKE_"))),
      }),
      config.ZKB_QUEUE_MAX,
      config.ZKB_WORKER_IDLE_MS,
      config.ZKB_REQUEST_TIMEOUT_MS
    );
    const server = await buildServer({ config, deviceRegistry: registry, devicePool: pool });
    // capture pino output to prove secrets never reach logs
    server.log.info = ((orig) => (...a: any[]) => { logs.push(JSON.stringify(a)); return orig.apply(server.log, a); })(server.log.info);
    return server;
  }

  beforeAll(async () => { app = await boot(); });
  afterAll(async () => {
    await app.close();
    fs.rmSync(logFile, { force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
  });
  beforeEach(() => fs.rmSync(logFile, { force: true }));

  const get = (url: string, key = "read-key") => app.inject({ method: "GET", url, headers: H(key) });

  it("every route is registered and listed in OpenAPI with its tag", async () => {
    const spec = (await app.inject({ method: "GET", url: "/openapi.json" })).json();
    for (const r of routes) {
      const p = `/v1${r.path}`.replace(/:(\w+)/g, "{$1}");
      const op = spec.paths[p]?.[r.method.toLowerCase()];
      expect(op, `${r.method} ${p}`).toBeTruthy();
      expect(op.tags).toEqual([r.tag]);
      expect(op["x-destructive"]).toBe(Boolean(r.destructive));
    }
  });

  it("scopes: read key cannot write, write key cannot admin", async () => {
    const body = { enrollNumber: "9", name: "Z" };
    expect((await app.inject({ method: "POST", url: "/v1/devices/front/users", headers: H("read-key"), payload: body })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: "/v1/devices/front/enabled", headers: H("write-key"), payload: { enabled: true } })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/v1/devices/front/status" })).statusCode).toBe(401);
  });

  it("status uses the verified GetDeviceStatus codes", async () => {
    const res = await get("/v1/devices/front/status");
    expect(res.json()).toEqual({
      connected: true, usersCount: 3, fingerprintsCount: 3, operationLogsCount: 99, attendanceCount: 5,
      fingerprintsCapacity: 2000, usersCapacity: 1000, attendanceCapacity: 50000,
    });
    const codes = readCalls().filter((c) => c.method === "GetDeviceStatus").map((c) => c.args[1].in);
    expect(codes).toEqual([2, 3, 5, 6, 7, 8, 9]);
  });

  it("info and time", async () => {
    const info = (await get("/v1/devices/front/info")).json();
    expect(info).toMatchObject({ serialNumber: "FAKE123", firmwareVersion: "Ver 6.60 Apr 18 2025", platform: "ZLM60_TFT", mac: "00:17:61:12:0a:af" });
    expect((await get("/v1/devices/front/time")).json()).toEqual({ timestamp: "2026-11-30T20:43:21+05:30" });
  });

  it("attendance: tz offset, ascending order, args passed", async () => {
    const res = await get("/v1/devices/front/attendance");
    const { records, nextCursor } = res.json();
    expect(nextCursor).toBeNull();
    expect(records.map((r: any) => r.timestamp)).toEqual([
      "2026-11-30T18:03:00+05:30", "2026-11-30T18:03:13+05:30", "2026-11-30T18:06:25+05:30", "2026-11-30T18:07:20+05:30", "2026-12-01T00:30:00+05:30",
    ]);
    expect(records[0]).toEqual({ enrollNumber: "2", timestamp: "2026-11-30T18:03:00+05:30", verifyMode: 1, inOutMode: 255, workCode: 0 });
    const c = readCalls().find((x) => x.method === "SSR_GetGeneralLogData");
    expect(c.args[0]).toEqual({ in: 1 });
    expect(c.args).toHaveLength(11);
  });

  it("attendance: since inclusive / until exclusive, offset-aware", async () => {
    const q = (s: string) => encodeURIComponent(s);
    const r1 = (await get(`/v1/devices/front/attendance?since=${q("2026-11-30T18:03:13+05:30")}&until=${q("2026-11-30T18:07:20+05:30")}`)).json();
    expect(r1.records.map((r: any) => r.timestamp)).toEqual(["2026-11-30T18:03:13+05:30", "2026-11-30T18:06:25+05:30"]);
    // same instant written in UTC
    const r2 = (await get(`/v1/devices/front/attendance?since=${q("2026-11-30T12:33:13Z")}&until=${q("2026-11-30T12:37:20Z")}`)).json();
    expect(r2.records).toHaveLength(2);
    expect((await get("/v1/devices/front/attendance?since=yesterday")).statusCode).toBe(400);
    expect((await get("/v1/devices/front/attendance?since=2026-11-30T18:03:00")).statusCode).toBe(400); // no offset
  });

  it("attendance: cursor paging across 3 pages with no overlap", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url = `/v1/devices/front/attendance?limit=2${cursor ? `&cursor=${cursor}` : ""}`;
      const j = (await get(url)).json();
      seen.push(...j.records.map((r: any) => r.timestamp));
      cursor = j.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(5);
    expect((await get("/v1/devices/front/attendance?cursor=%21%21")).statusCode).toBe(400);
    expect((await get("/v1/devices/front/attendance?limit=0")).statusCode).toBe(400);
  });

  it("users: list (with cards), get, 404", async () => {
    const list = (await get("/v1/devices/front/users?includeCard=true")).json();
    expect(list.users).toEqual([
      { enrollNumber: "1", name: "Piyush", privilege: 3, enabled: true, cardNumber: "0" },
      { enrollNumber: "2", name: "A", privilege: 0, enabled: true, cardNumber: "123456" },
      { enrollNumber: "3", name: "D", privilege: 0, enabled: true, cardNumber: "0" },
    ]);
    expect((await get("/v1/devices/front/users")).json().users[0]).not.toHaveProperty("cardNumber");
    expect((await get("/v1/devices/front/users/2")).json()).toEqual({ enrollNumber: "2", name: "A", privilege: 0, enabled: true });
    const miss = await get("/v1/devices/front/users/99");
    expect(miss.statusCode).toBe(404);
    expect(miss.headers["content-type"]).toContain("application/problem+json");
    expect((await get("/v1/devices/front/users/bad%20id")).statusCode).toBe(400);
  });

  it("users: create passes exact SDK args, card staged first; 409 on duplicate", async () => {
    const res = await app.inject({ method: "POST", url: "/v1/devices/front/users", headers: H("write-key"), payload: { enrollNumber: "7", name: "Zed", privilege: 1, cardNumber: "555" } });
    expect(res.statusCode).toBe(201);
    expect(res.headers.location).toBe("/v1/devices/front/users/7");
    const calls = readCalls().map((c) => c.method);
    expect(calls.indexOf("SetStrCardNumber")).toBeLessThan(calls.indexOf("SSR_SetUserInfo"));
    const set = readCalls().find((c) => c.method === "SSR_SetUserInfo");
    expect(set.args.map((a: any) => a.in)).toEqual([1, "7", "Zed", "", 1, true]);
    const dup = await app.inject({ method: "POST", url: "/v1/devices/front/users", headers: H("write-key"), payload: { enrollNumber: "7", name: "Zed" } });
    expect(dup.statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/v1/devices/front/users", headers: H("write-key"), payload: { name: "no id" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/v1/devices/front/users", headers: H("write-key"), payload: { enrollNumber: "8", name: "x", bogus: 1 } })).statusCode).toBe(400);
  });

  it("users: update keeps omitted fields", async () => {
    const res = await app.inject({ method: "PUT", url: "/v1/devices/front/users/1", headers: H("write-key"), payload: { name: "Renamed" } });
    expect(res.json()).toEqual({ enrollNumber: "1", name: "Renamed", privilege: 3, enabled: true });
    const set = readCalls().find((c) => c.method === "SSR_SetUserInfo");
    expect(set.args.map((a: any) => a.in)).toEqual([1, "1", "Renamed", "", 3, true]);
    expect((await app.inject({ method: "PUT", url: "/v1/devices/front/users/404", headers: H("write-key"), payload: { name: "x" } })).statusCode).toBe(404);
  });

  it("a deleted user is 404 immediately (lookup refreshes the SDK cache first)", async () => {
    const on = await boot({ ZKB_ALLOW_DESTRUCTIVE: "true" });
    const h = H("admin-key", { "x-confirm": "front" });
    await on.inject({ method: "POST", url: "/v1/devices/front/users", headers: h, payload: { enrollNumber: "55", name: "tmp" } });
    expect((await on.inject({ method: "GET", url: "/v1/devices/front/users/55", headers: h })).statusCode).toBe(200);
    expect((await on.inject({ method: "DELETE", url: "/v1/devices/front/users/55", headers: h })).statusCode).toBe(204);
    expect((await on.inject({ method: "GET", url: "/v1/devices/front/users/55", headers: h })).statusCode).toBe(404);
    await on.close();
  });

  it("operation logs and templates", async () => {
    const ops = (await get("/v1/devices/front/operation-logs")).json();
    expect(ops.records).toHaveLength(2);
    expect(ops.records[0].timestamp).toBe("2026-11-26T11:47:00+05:30");
    const t = (await get("/v1/devices/front/users/1/templates/0")).json();
    expect(t).toMatchObject({ enrollNumber: "1", fingerIndex: 0, templateBase64: "VEVNUExBVEU=" });
    expect((await get("/v1/devices/front/users/1/templates/5")).statusCode).toBe(404);
  });

  it("unknown device -> 404", async () => {
    expect((await get("/v1/devices/nope/status")).statusCode).toBe(404);
  });

  it("destructive: blocked by default, needs flag + X-Confirm, user delete uses backup number 12", async () => {
    const del = (headers: any) => app.inject({ method: "DELETE", url: "/v1/devices/front/attendance", headers });
    expect((await del(H("admin-key", { "x-confirm": "front" }))).statusCode).toBe(403); // flag off
    const on = await boot({ ZKB_ALLOW_DESTRUCTIVE: "true" });
    const d = (m: string, url: string, headers: any) => on.inject({ method: m, url, headers });
    expect((await d("DELETE", "/v1/devices/front/attendance", H("admin-key"))).statusCode).toBe(403);
    expect((await d("DELETE", "/v1/devices/front/attendance", H("admin-key", { "x-confirm": "other" }))).statusCode).toBe(403);
    expect((await d("DELETE", "/v1/devices/front/attendance", H("write-key", { "x-confirm": "front" }))).statusCode).toBe(403); // scope
    expect((await d("DELETE", "/v1/devices/front/attendance", H("admin-key", { "x-confirm": "front" }))).statusCode).toBe(204);
    expect((await d("POST", "/v1/devices/front/restart", H("admin-key", { "x-confirm": "front" }))).statusCode).toBe(202);
    expect((await d("DELETE", "/v1/devices/front/users/2", H("admin-key", { "x-confirm": "front" }))).statusCode).toBe(204);
    const del2 = readCalls().find((c) => c.method === "SSR_DeleteEnrollDataExt");
    expect(del2.args.map((a: any) => a.in)).toEqual([1, "2", 12]);
    await on.close();
  });

  it("empty attendance table -> [] not 502 (firmware answers false to ReadGeneralLogData)", async () => {
    const e = await boot({ FAKE_EMPTY: "1" });
    const h = H("read-key");
    const res = await e.inject({ method: "GET", url: "/v1/devices/front/attendance", headers: h });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ records: [], nextCursor: null });
    await e.close();
  });

  it("empty user table -> [] and 404 not 502 (firmware answers false to ReadAllUserID)", async () => {
    const e = await boot({ FAKE_NO_USERS: "1" });
    const h = H("read-key");
    const list = await e.inject({ method: "GET", url: "/v1/devices/front/users", headers: h });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ users: [], nextCursor: null });
    expect((await e.inject({ method: "GET", url: "/v1/devices/front/users/1", headers: h })).statusCode).toBe(404);
    // a first user can still be created on an empty device (the empty false must not read as "exists")
    const created = await e.inject({ method: "POST", url: "/v1/devices/front/users", headers: H("write-key"), payload: { enrollNumber: "1", name: "P" } });
    expect(created.statusCode).toBe(201);
    await e.close();
  });

  it("a false from a table-read entry point with rows present is still a 502 rejection", async () => {
    const e = await boot({ FAKE_REJECT_READS: "1" });
    const h = H("read-key");
    const att = await e.inject({ method: "GET", url: "/v1/devices/front/attendance", headers: h });
    expect(att.statusCode).toBe(502);
    expect(att.json().type).toBe("urn:zk-bridge:problem:device-rejected");
    expect((await e.inject({ method: "GET", url: "/v1/devices/front/users", headers: h })).statusCode).toBe(502);
    await e.close();
  });

  it("the comm key never appears in responses or logs", async () => {
    const urls = ["/v1/devices", "/v1/devices/front", "/v1/devices/front/info", "/v1/devices/front/users", "/openapi.json"];
    for (const u of urls) expect((await get(u)).body).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "").not.toContain(SECRET);
  });

  it("doors: get, set, state", async () => {
    const r1 = await get("/v1/devices/front/doors");
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toHaveProperty("doors");
    
    const setRes = await app.inject({ method: "PUT", url: "/v1/devices/front/doors", headers: H("write-key"), payload: { doors: "group1" } });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json()).toEqual({ doors: "group1" });
    
    const stateRes = await get("/v1/devices/front/doors/state");
    expect(stateRes.statusCode).toBe(200);
    expect(stateRes.json()).toHaveProperty("state");
  });

  it("bells: get and set", async () => {
    const r1 = await get("/v1/devices/front/bells");
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toHaveProperty("bells");
    
    const setRes = await app.inject({ method: "PUT", url: "/v1/devices/front/bells", headers: H("write-key"), payload: { bells: "schedule" } });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json()).toEqual({ bells: "schedule" });
  });

  it("holidays: get and set", async () => {
    const r1 = await get("/v1/devices/front/holidays");
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toHaveProperty("holidays");
    
    const setRes = await app.inject({ method: "PUT", url: "/v1/devices/front/holidays", headers: H("write-key"), payload: { holidays: "2026-01-26" } });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json()).toEqual({ holidays: "2026-01-26" });
  });

  it("settings: get and set", async () => {
    const r1 = await get("/v1/devices/front/settings?key=testkey");
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toMatchObject({ key: "testkey" });
    
    const setRes = await app.inject({ method: "PUT", url: "/v1/devices/front/settings", headers: H("write-key"), payload: { key: "mykey", value: "myvalue" } });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json()).toEqual({ key: "mykey", value: "myvalue" });
    
    expect((await get("/v1/devices/front/settings")).statusCode).toBe(400);
  });

  it("SMS: get, set, delete", async () => {
    const r1 = await get("/v1/devices/front/sms");
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toHaveProperty("receiver");
    expect(r1.json()).toHaveProperty("message");
    
    const setRes = await app.inject({ method: "POST", url: "/v1/devices/front/sms", headers: H("write-key"), payload: { receiver: "9876543210", message: "Alert" } });
    expect(setRes.statusCode).toBe(201);
    expect(setRes.json()).toEqual({ receiver: "9876543210", message: "Alert" });
    
    const on = await boot({ ZKB_ALLOW_DESTRUCTIVE: "true" });
    const delRes = await on.inject({ method: "DELETE", url: "/v1/devices/front/sms", headers: H("admin-key", { "x-confirm": "front" }) });
    expect(delRes.statusCode).toBe(204);
    await on.close();
  });

  it("delete single fingerprint template", async () => {
    const on = await boot({ ZKB_ALLOW_DESTRUCTIVE: "true" });
    const h = H("admin-key", { "x-confirm": "front" });
    const delRes = await on.inject({ method: "DELETE", url: "/v1/devices/front/users/1/templates/0", headers: h });
    expect(delRes.statusCode).toBe(204);
    await on.close();
  });

  it("power-off and factory-reset (destructive)", async () => {
    const on = await boot({ ZKB_ALLOW_DESTRUCTIVE: "true" });
    const h = H("admin-key", { "x-confirm": "front" });
    
    const powerRes = await on.inject({ method: "POST", url: "/v1/devices/front/power-off", headers: h });
    expect(powerRes.statusCode).toBe(202);
    expect(powerRes.json()).toMatchObject({ message: expect.any(String) });
    
    const factoryRes = await on.inject({ method: "POST", url: "/v1/devices/front/factory-reset", headers: h });
    expect(factoryRes.statusCode).toBe(204);
    await on.close();
  });

  it("attendance range delete (destructive)", async () => {
    const on = await boot({ ZKB_ALLOW_DESTRUCTIVE: "true" });
    const h = H("admin-key", { "x-confirm": "front" });
    
    const q = (s: string) => encodeURIComponent(s);
    const delRes = await on.inject({ method: "DELETE", url: `/v1/devices/front/attendance-range?since=${q("2026-11-30T18:00:00+05:30")}&until=${q("2026-12-01T00:00:00+05:30")}`, headers: h });
    expect(delRes.statusCode).toBe(204);
    
    // Missing range params
    expect((await on.inject({ method: "DELETE", url: "/v1/devices/front/attendance-range", headers: h })).statusCode).toBe(400);
    await on.close();
  });

  it("CSV bulk import users", async () => {
    const on = await boot({ ZKB_ALLOW_DESTRUCTIVE: "true" });
    const h = H("write-key");
    
    const csv = "EmployeeCode,EmployeeName,CardNumber\n101,Alice,CARD1\n102,Bob,CARD2\n103,Charlie\n";
    const res = await on.inject({ method: "POST", url: "/v1/devices/front/users-import", headers: h, payload: { csv } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toHaveProperty("imported");
    expect(body).toHaveProperty("updated");
    expect(body).toHaveProperty("errors");
    expect(body.imported + body.updated).toBeGreaterThan(0);
    
    await on.close();
  });

  it("firmware update endpoint exists (destructive)", async () => {
    const on = await boot({ ZKB_ALLOW_DESTRUCTIVE: "true" });
    const h = H("admin-key", { "x-confirm": "front" });
    
    const res = await on.inject({ method: "POST", url: "/v1/devices/front/firmware", headers: h, payload: {} });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ message: expect.any(String) });
    
    await on.close();
  });
});
