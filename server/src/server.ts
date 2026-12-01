import fastify, { FastifyError } from "fastify";
import fastifySwagger from "@fastify/swagger";
import { Config, loadConfig, splitCommand } from "./config.js";
import { Device, loadRegistry, resolveCommKey } from "./registry.js";
import { parseApiKeys, setupAuthPlugin } from "./auth.js";
import { isProblemError } from "./errors.js";
import { DevicePool } from "./worker/DevicePool.js";
import { setupRoutes } from "./routes/index.js";
import { pusherFromConfig } from "./push/pusher.js";
import { syncerFromConfig } from "./sync/syncer.js";
import { requireScope } from "./auth.js";
import { loadBridgeConfigYaml, resolveBridgeConfig } from "./bridge-config.js";
import fs from "fs";
import { fileURLToPath } from "url";
import path from "path";

export interface ServerOptions {
  config: Config;
  deviceRegistry: Map<string, Device>;
  devicePool: DevicePool;
}

export async function buildServer(
  opts: Partial<ServerOptions> = {}
): Promise<any> {
  // Load config from YAML or env vars
  let config = opts.config;
  if (!config) {
    const configPath = process.env.ZKB_CONFIG_FILE || "./config/zk-bridge.yaml";
    const bridgeYaml = loadBridgeConfigYaml(configPath);
    const resolved = resolveBridgeConfig(bridgeYaml, process.env);

    // If YAML exists, use it; otherwise fall back to env-based config
    if (bridgeYaml) {
      // Build config from resolved YAML + env overrides
      config = {
        ZKB_HOST: process.env.ZKB_HOST || resolved.serverHost,
        ZKB_PORT: parseInt(process.env.ZKB_PORT || String(resolved.serverPort), 10),
        ZKB_DEVICES_FILE: process.env.ZKB_DEVICES_FILE || "/config/devices.yaml",
        ZKB_API_KEYS: process.env.ZKB_API_KEYS || "",
        ZKB_WORKER_CMD: process.env.ZKB_WORKER_CMD || "wine64 /opt/sdk/zkworker.exe",
        ZKB_SDK_DIR: process.env.ZKB_SDK_DIR || "/sdk",
        ZKB_QUEUE_MAX: parseInt(process.env.ZKB_QUEUE_MAX || "50", 10),
        ZKB_WORKER_IDLE_MS: parseInt(process.env.ZKB_WORKER_IDLE_MS || "30000", 10),
        ZKB_REQUEST_TIMEOUT_MS: parseInt(process.env.ZKB_REQUEST_TIMEOUT_MS || "30000", 10),
        ZKB_ALLOW_DESTRUCTIVE: process.env.ZKB_ALLOW_DESTRUCTIVE || (resolved.allowDestructive ? "true" : "false"),
        ZKB_LOG_LEVEL: process.env.ZKB_LOG_LEVEL || (resolved.logLevel as any),
        ZKB_PUSH_URL: process.env.ZKB_PUSH_URL,
        ZKB_PUSH_SECRET: process.env.ZKB_PUSH_SECRET,
        ZKB_PUSH_INTERVAL_MS: parseInt(process.env.ZKB_PUSH_INTERVAL_MS || "30000", 10),
        ZKB_PUSH_BATCH_SIZE: parseInt(process.env.ZKB_PUSH_BATCH_SIZE || "200", 10),
        ZKB_PUSH_STATE_FILE: process.env.ZKB_PUSH_STATE_FILE || "./data/push-state.json",
        ZKB_PUSH_INITIAL: process.env.ZKB_PUSH_INITIAL || "now",
        ZKB_PUSH_DEVICES: process.env.ZKB_PUSH_DEVICES,
        ZKB_PUSH_FULL_SCAN_MS: parseInt(process.env.ZKB_PUSH_FULL_SCAN_MS || "600000", 10),
        ZKB_PUSH_ALLOW_INSECURE: process.env.ZKB_PUSH_ALLOW_INSECURE || "false",
        ZKB_PUSH_TIMEOUT_MS: parseInt(process.env.ZKB_PUSH_TIMEOUT_MS || "15000", 10),
      } as any as Config;
    } else {
      // Fall back to env-based config
      config = loadConfig();
    }
  }

  const app = fastify({
    // unknown body/query fields are a 400, not silently dropped
    ajv: { customOptions: { removeAdditional: false } },
    logger:
      config.ZKB_LOG_LEVEL === "silent"
        ? false
        : {
            level: config.ZKB_LOG_LEVEL,
          },
  });

  // Store config on server for later use
  (app as any).config = config;

  // Set up swagger/OpenAPI
  await app.register(fastifySwagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "ZK Bridge API",
        version: "0.1.0",
      },
      servers: [
        {
          url: "/",
        },
      ],
      components: {
        securitySchemes: {
          bearer: {
            type: "http",
            scheme: "bearer",
          },
        },
      },
    },
  });

  // Load device registry
  const deviceRegistry =
    opts.deviceRegistry || loadRegistry(config.ZKB_DEVICES_FILE);

  // Parse API keys
  const apiKeys = parseApiKeys(config.ZKB_API_KEYS);

  // Set up auth plugin
  setupAuthPlugin(app as any, apiKeys);

  // Create device pool
  const getWorkerEnv = (deviceId: string) => {
    const device = deviceRegistry.get(deviceId);
    if (!device) {
      return {};
    }

    const env: Record<string, string> = {
      ZKB_SDK_DIR: config.ZKB_SDK_DIR,
    };

    // Resolve the comm key from env
    const commKeyValue = resolveCommKey(device);
    if (commKeyValue) {
      env.ZKPWD = commKeyValue;
    }

    return env;
  };

  const devicePool =
    opts.devicePool ||
    new DevicePool(
      splitCommand(config.ZKB_WORKER_CMD)[0]!,
      splitCommand(config.ZKB_WORKER_CMD).slice(1),
      getWorkerEnv,
      config.ZKB_QUEUE_MAX,
      config.ZKB_WORKER_IDLE_MS,
      config.ZKB_REQUEST_TIMEOUT_MS,
      (deviceId: string) => {
        const d = deviceRegistry.get(deviceId);
        return d ? [{ in: d.host }, { in: d.port }] : null;
      }
    );

  // Set up routes
  await setupRoutes(app as any, deviceRegistry, devicePool, config);

  // Push to CoreOne (off unless ZKB_PUSH_URL is set)
  const pusher = pusherFromConfig(config, deviceRegistry, devicePool, app.log);
  (app as any).pusher = pusher;
  app.get(
    "/v1/push/status",
    { preHandler: requireScope("read"), schema: { tags: ["push"], summary: "Push-to-CoreOne progress per device", security: [{ bearer: [] }] } },
    async () => (pusher ? pusher.getStatus() : { enabled: false })
  );

  // Sync from CoreOne (off unless coreone.url is set in YAML)
  const bridgeYaml = loadBridgeConfigYaml(process.env.ZKB_CONFIG_FILE || "./config/zk-bridge.yaml");
  const resolved = resolveBridgeConfig(bridgeYaml, process.env);
  const pkgJsonPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../package.json");
  let bridgeVersion = "0.1.0";
  try {
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
    bridgeVersion = pkgJson.version;
  } catch {
    // keep default
  }

  const syncer = syncerFromConfig(
    {
      coreoneUrl: resolved.coreoneUrl,
      coreoneNodeId: resolved.coreoneNodeId,
      coreoneSecret: resolved.coreoneSecret,
      coreoneSyncEveryMs: resolved.coreoneSyncEveryMs,
      coreoneFullReconcileEveryMs: resolved.coreoneFullReconcileEveryMs,
      version: bridgeVersion,
    },
    deviceRegistry,
    devicePool,
    app.log
  );
  (app as any).syncer = syncer;
  app.get(
    "/v1/sync/status",
    { preHandler: requireScope("read"), schema: { tags: ["sync"], summary: "Sync-with-CoreOne progress per device", security: [{ bearer: [] }] } },
    async () => (syncer ? syncer.getStatus() : { enabled: false })
  );

  if (pusher) app.addHook("onReady", async () => pusher.start());
  if (syncer) app.addHook("onReady", async () => syncer.start());
  // One ordered close hook: stop sync and push first, then end the worker processes (they would be orphaned otherwise)
  app.addHook("onClose", async () => {
    await syncer?.stop();
    await pusher?.stop();
    await devicePool.shutdown();
  });

  // Error handler for problem+json
  app.setErrorHandler((error: FastifyError, request: any, reply: any) => {
    if (isProblemError(error)) {
      reply.status(error.status).type("application/problem+json");
      // Add Retry-After for 503
      if (error.status === 503) {
        reply.header("Retry-After", "60");
      }
      return reply.send(error.toProblem());
    }

    if ((error as any).validation) {
      const problemError = {
        type: "urn:zk-bridge:problem:validation-error",
        title: "Validation Error",
        status: 400,
        detail: error.message,
        instance: request.url,
      };
      reply.status(400).type("application/problem+json");
      return reply.send(problemError);
    }

    // Log the error and send 500
    app.log.error(error);
    const problemError = {
      type: "urn:zk-bridge:problem:internal-server-error",
      title: "Internal Server Error",
      status: 500,
      detail: "An unexpected error occurred",
      instance: request.url,
    };
    reply.status(500).type("application/problem+json");
    return reply.send(problemError);
  });

  return app;
}
