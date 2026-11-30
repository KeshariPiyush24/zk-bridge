import { describe, it, expect, afterEach } from "vitest";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import type { AddressInfo } from "net";
import { buildServer } from "../src/server.js";
import { DevicePool } from "../src/worker/DevicePool.js";
import { loadConfig } from "../src/config.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const SECRET = "integration-secret-0123";
const H = { authorization: "Bearer read-key" };

async function waitFor(cond: () => boolean, ms = 12000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  if (!cond()) throw new Error("timed out waiting for condition");
}

let app: any;
let receiver: http.Server | undefined;
afterEach(async () => {
  await app?.close();
  await new Promise((r) => (receiver ? receiver.close(r) : r(null)));
  receiver = undefined;
});

async function boot(push: boolean) {
  const bodies: any[] = [];
  let url = "";
  if (push) {
    receiver = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => { bodies.push(JSON.parse(raw)); res.end("{}"); });
    });
    await new Promise<void>((r) => receiver!.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zkb-ps-"));
  for (const k of Object.keys(process.env)) if (k.startsWith("ZKB_") || k.startsWith("FAKE_")) delete process.env[k];
  Object.assign(process.env, {
    ZKB_API_KEYS: JSON.stringify([{ name: "r", key: "read-key", scopes: ["read"] }]),
    ZKB_LOG_LEVEL: "silent",
    ...(push ? { ZKB_PUSH_URL: url, ZKB_PUSH_SECRET: SECRET, ZKB_PUSH_INITIAL: "all", ZKB_PUSH_INTERVAL_MS: "1000", ZKB_PUSH_STATE_FILE: path.join(tmp, "s.json") } : {}),
  });
  const config = loadConfig();
  const registry = new Map([["front", { id: "front", host: "127.0.0.1", port: 4370, commKeyEnv: "X", timezone: "Asia/Kolkata", machineNumber: 1 }]]);
  const pool = new DevicePool("node", [path.join(dir, "fake-worker.mjs")], () => ({}), 10, 30000, 5000, () => [{ in: "127.0.0.1" }, { in: 4370 }]);
  app = await buildServer({ config, deviceRegistry: registry, devicePool: pool });
  await app.ready();
  return { bodies, tmp };
}

describe("push wired into the server", () => {
  it("disabled without ZKB_PUSH_URL", async () => {
    await boot(false);
    const r = await app.inject({ method: "GET", url: "/v1/push/status", headers: H });
    expect(r.json()).toEqual({ enabled: false });
    expect((await app.inject({ method: "GET", url: "/v1/push/status" })).statusCode).toBe(401);
  });

  it("pushes the device's punches through the real worker pool and reports progress", async () => {
    const { bodies } = await boot(true);
    await waitFor(() => bodies.length > 0);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ schema: "zk-bridge.attendance.v1", deviceId: "front", deviceSerial: "FAKE123" });
    expect(bodies[0].records).toHaveLength(5);
    const st = (await app.inject({ method: "GET", url: "/v1/push/status", headers: H })).json();
    expect(st.enabled).toBe(true);
    expect(st.target).toMatch(/\/hook$/);
    expect(st.devices[0]).toMatchObject({ deviceId: "front", consecutiveFailures: 0, lastError: null, recordsPushed: 5 });
    expect(JSON.stringify(st)).not.toContain(SECRET);
  }, 15000);

  it("close() stops the loop and shuts the worker down", async () => {
    const { bodies } = await boot(true);
    await waitFor(() => bodies.length > 0);
    await app.close();
    app = undefined;
    const n = bodies.length;
    await new Promise((r) => setTimeout(r, 1500));
    expect(bodies.length).toBe(n); // loop is dead after close
  });
});
