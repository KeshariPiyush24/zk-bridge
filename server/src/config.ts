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
});

/**
 * Splits a command line into [command, ...args]. Whitespace separates tokens; double quotes group
 * (so `"C:\\Program Files\\zk\\zkworker.exe" --x` works). No escapes, no variable expansion.
 */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  for (let m = re.exec(line); m; m = re.exec(line)) out.push(m[1] ?? m[2]!);
  if (out.length === 0) throw new Error("worker command is empty");
  return out;
}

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

  // `KEY=` in an env file means "unset" for the push settings
  const cleaned = Object.fromEntries(Object.entries(env).filter(([k, v]) => !(k.startsWith("ZKB_PUSH_") && v === "")));
  const config = configSchema.superRefine((c, ctx) => {
    if (!c.ZKB_PUSH_URL) return;
    if (!c.ZKB_PUSH_SECRET) ctx.addIssue({ code: "custom", path: ["ZKB_PUSH_SECRET"], message: "required when ZKB_PUSH_URL is set" });
    const u = new URL(c.ZKB_PUSH_URL);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !local && c.ZKB_PUSH_ALLOW_INSECURE !== "true") ctx.addIssue({ code: "custom", path: ["ZKB_PUSH_URL"], message: "must be https (plain http only for localhost, or set ZKB_PUSH_ALLOW_INSECURE=true for dev)" });
  }).parse(cleaned);
  return config;
}
