import { z } from "zod";
import fs from "fs";
import { parse as parseYaml } from "yaml";

const deviceSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9-_]+$/, "must be url-safe"),
  host: z.string().min(1).regex(/^[A-Za-z0-9.-]+$/, "must be an IPv4 address or hostname"),
  port: z.number().int().positive().default(4370),
  commKeyEnv: z.string(),
  timezone: z.string(),
  machineNumber: z.number().int().positive().default(1),
});

const devicesFileSchema = z.object({
  devices: z.array(deviceSchema),
});

export type Device = z.infer<typeof deviceSchema>;
export type DevicesFile = z.infer<typeof devicesFileSchema>;

export function loadRegistry(filePath: string): Map<string, Device> {
  const content = fs.readFileSync(filePath, "utf-8");
  const data = parseYaml(content) as unknown;

  const parsed = devicesFileSchema.parse(data);
  const registry = new Map<string, Device>();

  const seenIds = new Set<string>();

  for (const device of parsed.devices) {
    if (seenIds.has(device.id)) {
      throw new Error(`Duplicate device id: ${device.id}`);
    }
    seenIds.add(device.id);
    registry.set(device.id, device);
  }

  return registry;
}
