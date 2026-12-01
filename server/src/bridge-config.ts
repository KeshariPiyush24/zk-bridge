import { z } from "zod";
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
  key: z.string().min(1),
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
 * Full zk-bridge.yaml structure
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
});

export type BridgeConfig = z.infer<typeof bridgeConfigSchema>;

/**
 * Load zk-bridge.yaml if it exists, return null for fallback to env-based config.
 * Performs env var substitution and duration parsing.
 */
export function loadBridgeConfigYaml(filePath: string): BridgeConfig | null {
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

  return parsed;
}

export interface ResolvedBridgeConfig {
  serverHost: string;
  serverPort: number;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  allowDestructive: boolean;
  apiKeys?: z.infer<typeof apiKeySchema>[];
  coreoneUrl?: string;
  coreoneNodeId?: string;
  coreoneSecret?: string;
  coreoneSyncEveryMs?: number;
  coreoneFullReconcileEveryMs?: number;
  defaultPort?: number;
  defaultTimezone?: string;
  defaultMachineNumber?: number;
  defaultOnConflict?: "coreone-wins" | "device-wins" | "flag";
  defaultOnDeviceDelete?: "flag" | "delete" | "restore";
}

export function resolveBridgeConfig(bridgeYaml: BridgeConfig | null, env: NodeJS.ProcessEnv): ResolvedBridgeConfig {
  return {
    serverHost: bridgeYaml?.server?.host ?? env.ZKB_HOST ?? "0.0.0.0",
    serverPort: bridgeYaml?.server?.port ?? parseInt(env.ZKB_PORT || "8080", 10),
    logLevel: bridgeYaml?.server?.logLevel ?? (env.ZKB_LOG_LEVEL as any) ?? "info",
    allowDestructive: bridgeYaml?.server?.allowDestructive ?? env.ZKB_ALLOW_DESTRUCTIVE === "true",
    apiKeys: bridgeYaml?.server?.apiKeys,
    coreoneUrl: bridgeYaml?.coreone?.url,
    coreoneNodeId: bridgeYaml?.coreone?.nodeId,
    coreoneSecret: bridgeYaml?.coreone?.secret,
    coreoneSyncEveryMs: (bridgeYaml?.coreone as any)?.syncEveryMs,
    coreoneFullReconcileEveryMs: (bridgeYaml?.coreone as any)?.fullReconcileEveryMs,
    defaultPort: bridgeYaml?.defaults?.port,
    defaultTimezone: bridgeYaml?.defaults?.timezone,
    defaultMachineNumber: bridgeYaml?.defaults?.machineNumber,
    defaultOnConflict: bridgeYaml?.defaults?.onConflict,
    defaultOnDeviceDelete: bridgeYaml?.defaults?.onDeviceDelete,
  };
}
