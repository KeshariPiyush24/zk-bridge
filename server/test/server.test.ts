import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../src/server.js";
import { Device } from "../src/registry.js";
import { DevicePool } from "../src/worker/DevicePool.js";
import { loadConfig, splitCommand } from "../src/config.js";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe(
  "ZK Bridge Server",
  () => {
    let app: any;
    let deviceRegistry: Map<string, Device>;
    let devicePool: DevicePool;

    beforeAll(async () => {
      // Create a test device registry
      deviceRegistry = new Map([
        [
          "test-device-1",
          {
            id: "test-device-1",
            host: "127.0.0.1",
            port: 4370,
            commKeyEnv: "ZKB_TEST_KEY_1",
            timezone: "Asia/Kolkata",
            machineNumber: 1,
          },
        ],
      ]);

      // Set test keys with low timeouts for faster tests
      process.env.ZKB_TEST_KEY_1 = "000000";
      process.env.ZKB_API_KEYS = JSON.stringify([
        { name: "test-read", key: "key-read", scopes: ["read"] },
        { name: "test-write", key: "key-write", scopes: ["write"] },
        { name: "test-admin", key: "key-admin", scopes: ["admin"] },
      ]);
      process.env.ZKB_ALLOW_DESTRUCTIVE = "false";
      process.env.ZKB_WORKER_CMD = `node "${path.join(
        __dirname,
        "fake-worker.mjs"
      )}"`;
      process.env.ZKB_REQUEST_TIMEOUT_MS = "2000";
      process.env.ZKB_WORKER_IDLE_MS = "1000";

      // Build the server
      const config = loadConfig();
      devicePool = new DevicePool(
        splitCommand(config.ZKB_WORKER_CMD)[0],
        splitCommand(config.ZKB_WORKER_CMD).slice(1),
        (deviceId: string) => {
          const device = deviceRegistry.get(deviceId);
          if (!device) return {};
          return { ZKPWD: process.env[device.commKeyEnv] || "" };
        },
        config.ZKB_QUEUE_MAX,
        config.ZKB_WORKER_IDLE_MS,
        config.ZKB_REQUEST_TIMEOUT_MS
      );

      app = await buildServer({
        config,
        deviceRegistry,
        devicePool,
      });
    });

    afterAll(async () => {
      await devicePool.shutdown();
      await app.close();
    });

    it("GET /healthz without auth", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/healthz",
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.status).toBe("ok");
    });

    it("GET /readyz without auth", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/readyz",
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.status).toBe("ready");
    });

    it("GET /v1/devices requires auth (401)", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/devices",
      });

      expect(response.statusCode).toBe(401);
      const body = JSON.parse(response.body);
      expect(body.type).toContain("unauthorized");
    });

    it("GET /v1/devices with read scope", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/devices",
        headers: {
          authorization: "Bearer key-read",
        },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBe(1);
      expect(body[0].id).toBe("test-device-1");
    });

    it("GET /v1/devices/:id with reachability check", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/devices/test-device-1",
        headers: {
          authorization: "Bearer key-read",
        },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.id).toBe("test-device-1");
      expect(typeof body.reachable).toBe("boolean");
    });

    it("GET /v1/devices/:id not found (404)", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/devices/nonexistent",
        headers: {
          authorization: "Bearer key-read",
        },
      });

      expect(response.statusCode).toBe(404);
      const body = JSON.parse(response.body);
      expect(body.type).toContain("not-found");
    });

    it("POST /v1/devices/:id/sdk/:method requires admin scope (403)", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/v1/devices/test-device-1/sdk/GetSerialNumber",
        headers: {
          authorization: "Bearer key-read",
        },
        payload: {
          args: [{ out: "bstr" }],
        },
      });

      expect(response.statusCode).toBe(403);
      const body = JSON.parse(response.body);
      expect(body.type).toContain("forbidden");
    });

    it("POST /v1/devices/:id/sdk/:method destructive without flag (403)", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/v1/devices/test-device-1/sdk/Clear",
        headers: {
          authorization: "Bearer key-admin",
        },
        payload: {
          args: [],
        },
      });

      expect(response.statusCode).toBe(403);
      const body = JSON.parse(response.body);
      expect(body.detail).toContain("Destructive operations are disabled");
    });

    it("POST /v1/devices/:id/sdk/:method invalid method name (400)", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/v1/devices/test-device-1/sdk/Invalid-Method",
        headers: {
          authorization: "Bearer key-admin",
        },
        payload: {
          args: [],
        },
      });

      expect(response.statusCode).toBe(400);
    });

    it("problem+json error format", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/devices",
      });

      expect(response.statusCode).toBe(401);
      expect(response.headers["content-type"]).toContain(
        "application/problem+json"
      );
      const body = JSON.parse(response.body);
      expect(body.type).toBeDefined();
      expect(body.title).toBeDefined();
      expect(body.status).toBe(401);
      expect(body.detail).toBeDefined();
    });

    it("Bearer key auth works with write scope", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/devices",
        headers: {
          authorization: "Bearer key-write",
        },
      });

      expect(response.statusCode).toBe(200);
    });

    it("Bearer key auth rejects invalid key", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/devices",
        headers: {
          authorization: "Bearer invalid-key",
        },
      });

      expect(response.statusCode).toBe(401);
    });
  },
  {
    timeout: 30000,
  }
);
