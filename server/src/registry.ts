import { z } from "zod";
import fs from "fs";
import { parse as parseYaml } from "yaml";
import { loadBridgeConfigYaml } from "./config.js";

const deviceSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String).refine((s) => /^[a-zA-Z0-9-_]+$/.test(s), "must be url-safe"),
  host: z.string().min(1).regex(/^[A-Za-z0-9.-]+$/, "must be an IPv4 address or hostname"),
  port: z.number().int().positive().default(4370),
  commKey: z.union([z.string(), z.number()]).transform(String).optional(),
  commKeyEnv: z.string().optional(),
  timezone: z.string(),
  machineNumber: z.number().int().positive().default(1),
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

/** Per-device fields that may be set once under `defaults:`; a device's own value wins. */
const defaultsSchema = z.object({
  port: z.number().int().positive().optional(),
  timezone: z.string().optional(),
  machineNumber: z.number().int().positive().optional(),
  commKey: z.union([z.string(), z.number()]).transform(String).optional(),
  commKeyEnv: z.string().optional(),
  onConflict: z.enum(["coreone-wins", "device-wins", "flag"]).optional(),
  onDeviceDelete: z.enum(["flag", "delete", "restore"]).optional(),
}).strict();

const devicesFileSchema = z.object({
  defaults: defaultsSchema.optional(),
  devices: z.array(z.record(z.string(), z.unknown())),
});

/** The comm key string for a device: inline value, else the named env var, else "". */
export function resolveCommKey(d: Pick<Device, "commKey" | "commKeyEnv">): string {
  return d.commKey ?? (d.commKeyEnv ? process.env[d.commKeyEnv] ?? "" : "");
}

export type Device = z.infer<typeof deviceSchema>;

/**
 * Load devices from bridge.yaml if available, otherwise fall back to devices.yaml file.
 * First checks ZKB_CONFIG env var or ./bridge.yaml; if not found, tries ZKB_DEVICES_FILE.
 */
export function loadRegistry(devicesFilePath?: string): Map<string, Device> {
  const configPath = process.env.ZKB_CONFIG || "./bridge.yaml";
  
  // Try YAML config first
  const bridgeYaml = loadBridgeConfigYaml(configPath);
  
  if (bridgeYaml?.devices && bridgeYaml.devices.length > 0) {
    // Build registry from YAML devices
    const registry = new Map<string, Device>();
    const defaults = bridgeYaml.defaults ?? {};
    const seenIds = new Set<string>();

    for (const raw of bridgeYaml.devices) {
      const device = deviceSchema.parse({ ...defaults, ...raw });
      if (!device.enabled) continue;
      if (seenIds.has(device.id)) {
        throw new Error(`Duplicate device id: ${device.id}`);
      }
      seenIds.add(device.id);
      registry.set(device.id, device);
    }

    return registry;
  }

  // Fall back to devices.yaml file
  const filePath = devicesFilePath || process.env.ZKB_DEVICES_FILE || "/config/devices.yaml";
  if (!fs.existsSync(filePath)) {
    throw new Error(`Neither bridge.yaml devices nor ${filePath} found`);
  }

  const content = fs.readFileSync(filePath, "utf-8");
  const data = parseYaml(content) as unknown;

  const parsed = devicesFileSchema.parse(data);
  const defaults = parsed.defaults ?? {};
  const registry = new Map<string, Device>();

  const seenIds = new Set<string>();

  for (const raw of parsed.devices) {
    const device = deviceSchema.parse({ ...defaults, ...raw });
    if (!device.enabled) continue;
    if (seenIds.has(device.id)) {
      throw new Error(`Duplicate device id: ${device.id}`);
    }
    seenIds.add(device.id);
    registry.set(device.id, device);
  }

  return registry;
}
