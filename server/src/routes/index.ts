import { Device } from "../registry.js";
import { DevicePool } from "../worker/DevicePool.js";
import { Config } from "../config.js";
import { setupSystemRoutes } from "./system.js";
import { setupResourceRoutes } from "./resources.js";

export async function setupRoutes(
  fastify: any,
  deviceRegistry: Map<string, Device>,
  devicePool: DevicePool,
  config: Config
) {
  // System routes (health, readyz, devices list/get, escape hatch)
  await setupSystemRoutes(fastify, deviceRegistry, devicePool);

  // Device resource routes from routes.map.json
  await setupResourceRoutes(fastify, deviceRegistry, devicePool, config);
}
