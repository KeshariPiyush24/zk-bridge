import { z } from "zod";
import process from "process";
import fs from "fs";
import { parse as parseYaml } from "yaml";

/**
 * Parse duration strings: "30s", "5m", "2h", or bare integers (milliseconds).
 * Returns milliseconds. Rejects 0, negatives, and invalid formats.
 */
export function parseDuration(s: string | number): number {
  if (typeof s === "number") {
    if (!Number.isInteger(s) || s <= 0) {
      throw new Error(`duration must be a positive integer (milliseconds), got ${s}`);
    }
    return s;
  }

  const trimmed = s.trim();
  if (!trimmed) throw new Error("duration cannot be empty");

  const match = trimmed.match(/^(\d+)([smh]?)$/);
  if (!match) throw new Error(`invalid duration format: "${s}" (use "30s", "5m", "2h", or bare integer milliseconds)`);

  const [, numStr, unit] = match;
  const num = parseInt(numStr, 10);

  if (num <= 0) throw new Error(`duration must be positive, got ${num}`);

  if (unit === "s") return num * 1000;
  if (unit === "m") return num * 60 * 1000;
  if (unit === "h") return num * 60 * 60 * 1000;
  return num;
}

/**
 * Recursively substitute ${ENV_VAR} in string values.
 * Missing env vars throw a clear error naming the key path.
 */
export function substituteEnv(obj: unknown, keyPath: string[] = []): unknown {
  if (obj === null || obj === undefined) return obj;

  if (typeof obj === "string") {
    return obj.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, varName) => {
      const value = process.env[varName];
      if (value === undefined) {
        const pathStr = keyPath.length > 0 ? keyPath.join(".") : "root";
        throw new Error(`env var "${varName}" not set (referenced at ${pathStr})`);
      }
      return value;
    });
  }

  if (Array.isArray(obj)) {
    return obj.map((item, idx) => substituteEnv(item, [...keyPath, `[${idx}]`]));
  }

  if (typeof obj === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = substituteEnv(value, [...keyPath, key]);
    }
    return result;
  }

  return obj;
}

/**
 * API key entry
 */
const apiKeySchema = z.object({
  name: z.string().min(1),
  key: z.string().min(32, "API key must be at least 32 characters"),
  scopes: z.array(z.enum(["read", "write", "admin"])),
});

/**
 * Per-device override fields
 */
const deviceOverridesSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String).refine((s) => /^[a-zA-Z0-9-_]+$/.test(s), "must be url-safe"),
  host: z.string().min(1).regex(/^[A-Za-z0-9.-]+$/, "must be IPv4 or hostname"),
  port: z.number().int().positive().optional(),
  commKey: z.union([z.string(), z.number()]).transform(String).optional(),
  commKeyEnv: z.string().optional(),
  timezone: z.string().optional(),
  machineNumber: z.number().int().positive().optional(),
  enabled: z.boolean().default(true),
  tag: z.string().max(120).optional(),
  serial: z.string().optional(),
  syncEvery: z.union([z.string(), z.number()]).optional(),
  fullReconcileEvery: z.union([z.string(), z.number()]).optional(),
  onConflict: z.enum(["coreone-wins", "device-wins", "flag"]).optional(),
  onDeviceDelete: z.enum(["flag", "delete", "restore"]).optional(),
}).refine((d) => d.commKey !== undefined || d.commKeyEnv !== undefined, {
  message: "set commKey or commKeyEnv",
  path: ["commKey"],
});

/**
 * Full bridge.yaml structure
 */
const bridgeConfigSchema = z.object({
  coreone: z.object({
    url: z.string().url(),
    nodeId: z.string().min(1),
    secret: z.string().min(1),
    syncEvery: z.union([z.string(), z.number()]),
    fullReconcileEvery: z.union([z.string(), z.number()]),
  }).optional(),
  server: z.object({
    host: z.string().default("0.0.0.0"),
    port: z.number().int().positive().default(8080),
    logLevel: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    allowDestructive: z.boolean().default(false),
    frontDoorKey: z.string().optional(),
    apiKeys: z.array(apiKeySchema).optional(),
  }).optional(),
  defaults: z.object({
    port: z.number().int().positive().optional(),
    timezone: z.string().optional(),
    machineNumber: z.number().int().positive().optional(),
    commKey: z.union([z.string(), z.number()]).transform(String).optional(),
    commKeyEnv: z.string().optional(),
    onConflict: z.enum(["coreone-wins", "device-wins", "flag"]).optional(),
    onDeviceDelete: z.enum(["flag", "delete", "restore"]).optional(),
  }).optional(),
  devices: z.array(deviceOverridesSchema).optional(),
  worker: z.object({
    sdkDir: z.string().optional(),
    idleMs: z.number().int().positive().optional(),
    requestTimeoutMs: z.number().int().positive().optional(),
    queueMax: z.number().int().positive().optional(),
  }).optional(),
  push: z.object({
    url: z.string().url(),
    secret: z.string().min(16, "Push secret must be at least 16 characters"),
    intervalMs: z.number().int().positive().optional(),
    batchSize: z.number().int().positive().optional(),
    initial: z.string().optional(),
    stateFile: z.string().optional(),
  }).optional(),
});

export type BridgeYamlConfig = z.infer<typeof bridgeConfigSchema>;

/**
 * Load bridge.yaml if it exists, return null for fallback to env-based config.
 * Performs env var substitution and duration parsing.
 */
export function loadBridgeConfigYaml(filePath: string): BridgeYamlConfig | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  const content = fs.readFileSync(filePath, "utf-8");
  const raw = parseYaml(content) as unknown;

  // Substitute env vars first
  const substituted = substituteEnv(raw);

  // Parse and validate
  const parsed = bridgeConfigSchema.parse(substituted);

  // Transform duration strings to milliseconds
  if (parsed.coreone) {
    if (typeof parsed.coreone.syncEvery === "string" || typeof parsed.coreone.syncEvery === "number") {
      (parsed.coreone as any).syncEveryMs = parseDuration(parsed.coreone.syncEvery);
    }
    if (typeof parsed.coreone.fullReconcileEvery === "string" || typeof parsed.coreone.fullReconcileEvery === "number") {
      (parsed.coreone as any).fullReconcileEveryMs = parseDuration(parsed.coreone.fullReconcileEvery);
    }
  }

  if (parsed.devices) {
    for (const device of parsed.devices) {
      if (typeof device.syncEvery === "string" || typeof device.syncEvery === "number") {
        (device as any).syncEveryMs = parseDuration(device.syncEvery);
      }
      if (typeof device.fullReconcileEvery === "string" || typeof device.fullReconcileEvery === "number") {
        (device as any).fullReconcileEveryMs = parseDuration(device.fullReconcileEvery);
      }
    }
  }

  if (parsed.push) {
    if (typeof parsed.push.intervalMs === "number") {
      (parsed.push as any).intervalMsParsed = parsed.push.intervalMs;
    }
    if (typeof parsed.push.batchSize === "number") {
      (parsed.push as any).batchSizeParsed = parsed.push.batchSize;
    }
  }

  return parsed;
}

// Schema for the legacy environment-based config (kept for backward compat)
const configSchema = z.object({
  ZKB_HOST: z.string().default("0.0.0.0"),
  ZKB_PORT: z.coerce.number().int().positive().default(8080),
  ZKB_DEVICES_FILE: z.string().default("/config/devices.yaml"),
  ZKB_API_KEYS: z.string(),
  ZKB_API_KEYS_FILE: z.string().optional(),
  ZKB_WORKER_CMD: z.string().default("wine64 /opt/sdk/zkworker.exe"),
  ZKB_SDK_DIR: z.string().default("/sdk"),
  ZKB_WORKER_IDLE_MS: z.coerce.number().int().positive().default(30000),
  ZKB_QUEUE_MAX: z.coerce.number().int().positive().default(50),
  ZKB_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  ZKB_ALLOW_DESTRUCTIVE: z.enum(["true", "false"]).default("false"),
  // Push to CoreOne (disabled unless ZKB_PUSH_URL is set)
  ZKB_PUSH_URL: z.string().url().optional(),
  ZKB_PUSH_SECRET: z.string().min(16, "ZKB_PUSH_SECRET must be at least 16 characters").optional(),
  ZKB_PUSH_INTERVAL_MS: z.coerce.number().int().min(1000).default(30000),
  ZKB_PUSH_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(200),
  ZKB_PUSH_STATE_FILE: z.string().default("./data/push-state.json"),
  /** Where a never-seen device starts: `now` (device clock), `all` (whole table), or an ISO 8601 instant with offset. */
  ZKB_PUSH_INITIAL: z
    .string()
    .default("now")
    .refine((v) => v === "now" || v === "all" || /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v)), "must be now, all, or ISO 8601 with offset"),
  ZKB_PUSH_DEVICES: z.string().optional(),
  ZKB_PUSH_FULL_SCAN_MS: z.coerce.number().int().min(1000).default(600000),
  /** Dev only: allow a plain-http receiver that is not localhost (e.g. host.docker.internal). Never use over the internet. */
  ZKB_PUSH_ALLOW_INSECURE: z.enum(["true", "false"]).default("false"),
  ZKB_PUSH_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15000),
  ZKB_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  ZKB_KEY_FRONT_DOOR: z.string().optional(),
});

/**
 * Splits a command line into [command, ...args]. Whitespace separates tokens; double quotes group
 * (so `"C:\\Program Files\\zk\\zkworker.exe" --x` works). No escapes, no variable expansion.
 */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  const re = /\"([^\"]*)\"|(\S+)/g;
  for (let m = re.exec(line); m; m = re.exec(line)) out.push(m[1] ?? m[2]!);
  if (out.length === 0) throw new Error("worker command is empty");
  return out;
}

export type Config = z.infer<typeof configSchema>;

/**
 * Load config from bridge.yaml (if ZKB_CONFIG env is set or ./bridge.yaml exists),
 * falling back to environment variables. The returned Config shape remains unchanged
 * for backward compatibility with existing code.
 */
export function loadConfig(): Config {
  const env = process.env;
  const configPath = env.ZKB_CONFIG || "./bridge.yaml";

  // Try to load YAML first
  const bridgeYaml = loadBridgeConfigYaml(configPath);

  if (bridgeYaml) {
    // Build Config object from YAML + env overrides
    // Env vars always take precedence for backward compat

    // Handle API keys: from YAML or env
    let apiKeysJson = env.ZKB_API_KEYS;
    if (!apiKeysJson && bridgeYaml.server?.apiKeys) {
      apiKeysJson = JSON.stringify(bridgeYaml.server.apiKeys);
    }
    if (!apiKeysJson && env.ZKB_API_KEYS_FILE) {
      apiKeysJson = fs.readFileSync(env.ZKB_API_KEYS_FILE, "utf-8").trim();
    }
    if (!apiKeysJson) {
      throw new Error("ZKB_API_KEYS, ZKB_API_KEYS_FILE, or server.apiKeys in bridge.yaml must be set");
    }

    // Handle worker settings: YAML or env
    const workerConfig = bridgeYaml.worker ?? {};

    // Devices file: for now we still read from devices.yaml or use devices from YAML
    // But we'll keep ZKB_DEVICES_FILE for backward compat
    const devicesFile = env.ZKB_DEVICES_FILE || bridgeYaml.server?.host ? "/config/devices.yaml" : "/config/devices.yaml";

    // Build the Config object
    const config: Config = {
      ZKB_HOST: env.ZKB_HOST || bridgeYaml.server?.host || "0.0.0.0",
      ZKB_PORT: parseInt(env.ZKB_PORT || String(bridgeYaml.server?.port || 8080), 10),
      ZKB_DEVICES_FILE: env.ZKB_DEVICES_FILE || devicesFile,
      ZKB_API_KEYS: apiKeysJson,
      ZKB_API_KEYS_FILE: env.ZKB_API_KEYS_FILE,
      ZKB_WORKER_CMD: env.ZKB_WORKER_CMD || "wine64 /opt/sdk/zkworker.exe",
      ZKB_SDK_DIR: env.ZKB_SDK_DIR || workerConfig.sdkDir || "/sdk",
      ZKB_WORKER_IDLE_MS: parseInt(env.ZKB_WORKER_IDLE_MS || String(workerConfig.idleMs || 30000), 10),
      ZKB_QUEUE_MAX: parseInt(env.ZKB_QUEUE_MAX || String(workerConfig.queueMax || 50), 10),
      ZKB_REQUEST_TIMEOUT_MS: parseInt(env.ZKB_REQUEST_TIMEOUT_MS || String(workerConfig.requestTimeoutMs || 30000), 10),
      ZKB_ALLOW_DESTRUCTIVE: (env.ZKB_ALLOW_DESTRUCTIVE || (bridgeYaml.server?.allowDestructive ? "true" : "false")) as "true" | "false",
      ZKB_LOG_LEVEL: (env.ZKB_LOG_LEVEL || bridgeYaml.server?.logLevel || "info") as any,
      ZKB_PUSH_URL: env.ZKB_PUSH_URL || bridgeYaml.push?.url,
      ZKB_PUSH_SECRET: env.ZKB_PUSH_SECRET || bridgeYaml.push?.secret,
      ZKB_PUSH_INTERVAL_MS: parseInt(env.ZKB_PUSH_INTERVAL_MS || String(bridgeYaml.push?.intervalMs || 30000), 10),
      ZKB_PUSH_BATCH_SIZE: parseInt(env.ZKB_PUSH_BATCH_SIZE || String(bridgeYaml.push?.batchSize || 200), 10),
      ZKB_PUSH_STATE_FILE: env.ZKB_PUSH_STATE_FILE || bridgeYaml.push?.stateFile || "./data/push-state.json",
      ZKB_PUSH_INITIAL: env.ZKB_PUSH_INITIAL || bridgeYaml.push?.initial || "now",
      ZKB_PUSH_DEVICES: env.ZKB_PUSH_DEVICES,
      ZKB_PUSH_FULL_SCAN_MS: parseInt(env.ZKB_PUSH_FULL_SCAN_MS || "600000", 10),
      ZKB_PUSH_ALLOW_INSECURE: (env.ZKB_PUSH_ALLOW_INSECURE || "false") as "true" | "false",
      ZKB_PUSH_TIMEOUT_MS: parseInt(env.ZKB_PUSH_TIMEOUT_MS || "15000", 10),
      ZKB_KEY_FRONT_DOOR: env.ZKB_KEY_FRONT_DOOR || bridgeYaml.server?.frontDoorKey,
    };

    // Validate using configSchema
    const cleaned = Object.fromEntries(Object.entries(config).filter(([k, v]) => !(k.startsWith("ZKB_PUSH_") && v === "")));
    return configSchema.parse(cleaned);
  }

  // Fall back to env-based config (legacy)
  const env_copy = { ...env };

  // Handle API keys from either env var or file
  if (!env_copy.ZKB_API_KEYS && env_copy.ZKB_API_KEYS_FILE) {
    env_copy.ZKB_API_KEYS = fs.readFileSync(env_copy.ZKB_API_KEYS_FILE, "utf-8").trim();
  }

  if (!env_copy.ZKB_API_KEYS) {
    throw new Error("ZKB_API_KEYS or ZKB_API_KEYS_FILE must be set");
  }

  // `KEY=` in an env file means "unset" for the push settings
  const cleaned = Object.fromEntries(Object.entries(env_copy).filter(([k, v]) => !(k.startsWith("ZKB_PUSH_") && v === "")));
  const config = configSchema.superRefine((c, ctx) => {
    if (!c.ZKB_PUSH_URL) return;
    if (!c.ZKB_PUSH_SECRET) ctx.addIssue({ code: "custom", path: ["ZKB_PUSH_SECRET"], message: "required when ZKB_PUSH_URL is set" });
    const u = new URL(c.ZKB_PUSH_URL);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !local && c.ZKB_PUSH_ALLOW_INSECURE !== "true") ctx.addIssue({ code: "custom", path: ["ZKB_PUSH_URL"], message: "must be https (plain http only for localhost, or set ZKB_PUSH_ALLOW_INSECURE=true for dev)" });
  }).parse(cleaned);
  return config;
}
