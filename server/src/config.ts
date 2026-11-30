import { z } from "zod";
import process from "process";
import fs from "fs";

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
  ZKB_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(): Config {
  const env = process.env;

  // Handle API keys from either env var or file
  if (!env.ZKB_API_KEYS && env.ZKB_API_KEYS_FILE) {
    env.ZKB_API_KEYS = fs.readFileSync(env.ZKB_API_KEYS_FILE, "utf-8").trim();
  }

  if (!env.ZKB_API_KEYS) {
    throw new Error("ZKB_API_KEYS or ZKB_API_KEYS_FILE must be set");
  }

  const config = configSchema.parse(env);
  return config;
}
