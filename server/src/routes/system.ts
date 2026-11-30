import {
  NotFoundError,
  DeviceUnreachableError,
  ProblemError,
  ValidationError,
} from "../errors.js";
import { requireScope } from "../auth.js";
import { assertDestructiveAllowed } from "../gate.js";
import { Device } from "../registry.js";
import { DevicePool } from "../worker/DevicePool.js";

export async function setupSystemRoutes(
  fastify: any,
  deviceRegistry: Map<string, Device>,
  devicePool: DevicePool
) {
  fastify.get("/healthz", async () => {
    return { status: "ok" };
  });

  fastify.get("/readyz", async () => {
    return { status: "ready" };
  });

  fastify.get("/openapi.json", { schema: { hide: true } }, async () => fastify.swagger());

  fastify.get(
    "/v1/devices",
    {
      preHandler: requireScope("read"),
    },
    async () => {
      return Array.from(deviceRegistry.values()).map((d) => ({
        id: d.id,
        host: d.host,
        port: d.port,
        timezone: d.timezone,
        machineNumber: d.machineNumber,
      }));
    }
  );

  fastify.get(
    "/v1/devices/:id",
    {
      preHandler: requireScope("read"),
    },
    async (request: any, _reply: any) => {
      const { id } = request.params as { id: string };
      const device = deviceRegistry.get(id);

      if (!device) {
        throw new NotFoundError(`Device not found: ${id}`, `/v1/devices/${id}`);
      }

      let reachable = false;
      try {
        // Try a cheap call to check reachability
        await devicePool.call(id, "GetSerialNumber", [{ out: "bstr" }]);
        reachable = true;
      } catch (err) {
        // Not reachable or error occurred
        reachable = false;
      }

      return {
        id: device.id,
        host: device.host,
        port: device.port,
        timezone: device.timezone,
        machineNumber: device.machineNumber,
        reachable,
      };
    }
  );

  fastify.post(
    "/v1/devices/:id/sdk/:method",
    {
      preHandler: requireScope("admin"),
    },
    async (request: any, _reply: any) => {
      const { id, method } = request.params as { id: string; method: string };
      const { args } = (request.body as any) || { args: [] };

      // Validate method name
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(method)) {
        throw new ValidationError(
          "Method name must match pattern /^[A-Za-z_][A-Za-z0-9_]*$/"
        );
      }

      const device = deviceRegistry.get(id);
      if (!device) {
        throw new NotFoundError(`Device not found: ${id}`, `/v1/devices/${id}`);
      }

      const destructivePattern =
        /^(Clear|Delete|Format|Restart|PowerOff|SSR_Delete|SSR_Clear|Upgrade|Reset)/;
      if (destructivePattern.test(method)) {
        assertDestructiveAllowed(
          (request.server as any).config,
          request.headers["x-confirm"],
          id,
          `SDK method ${method}`
        );
      }

      try {
        const result = await devicePool.call(id, method, args);
        return result;
      } catch (err) {
        if (err instanceof ProblemError) {
          throw err;
        }
        throw new DeviceUnreachableError(
          `Failed to call ${method}: ${err instanceof Error ? err.message : String(err)}`,
          id
        );
      }
    }
  );
}
