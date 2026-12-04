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
    config = loadConfig();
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
  const bridgeYaml = loadBridgeConfigYaml(process.env.ZKB_CONFIG || "./bridge.yaml");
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
