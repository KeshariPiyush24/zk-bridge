// REST resources for a device. Single source of truth: this table (docs/ROUTES.md is generated prose).
// Every handler talks to the device only through ctx.call(), which is serialized per device by the pool.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Config } from "../config.js";
import type { Device } from "../registry.js";
import type { DevicePool } from "../worker/DevicePool.js";
import { requireScope, type Scope } from "../auth.js";
import { assertDestructiveAllowed } from "../gate.js";
import {
  ConflictError,
  DeviceRejectedError,
  DeviceUnreachableError,
  NotFoundError,
  ProblemError,
  RequestTimeoutError,
  ValidationError,
} from "../errors.js";
import { instantToWall, wallToInstant, wallToIso } from "../time.js";

type Arg = { in: string | number | boolean } | { out: "bstr" | "i32" | "bool" | "f64" };
interface CallResult {
  ret: unknown;
  out: unknown[];
}
interface Ctx {
  device: Device;
  query: Record<string, any>;
  body: Record<string, any>;
  params: Record<string, string>;
  /** Raw SDK call. Never throws on `ret:false`; use `must` for that. */
  call(method: string, args: Arg[]): Promise<CallResult>;
  /** SDK call that must return true. */
  must(method: string, args: Arg[]): Promise<CallResult>;
}
interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}
interface Route {
  id: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string; // relative to /v1
  tag: string;
  summary: string;
  scope: Scope;
  destructive?: boolean;
  experimental?: boolean;
  schema?: { querystring?: object; body?: object; params?: object };
  handler(ctx: Ctx): Promise<Reply>;
}

const I = (v: string | number | boolean): Arg => ({ in: v });
const O = (t: "bstr" | "i32" | "bool" | "f64"): Arg => ({ out: t });

const str = { type: "string" } as const;
const pathParamSchemas: Record<string, object> = {
  id: str,
  enrollNumber: { type: "string", pattern: "^[0-9A-Za-z]{1,24}$" },
  fingerIndex: { type: "integer", minimum: 0, maximum: 9 },
};
const paramsFor = (path: string) => ({
  type: "object",
  properties: Object.fromEntries([...path.matchAll(/:(\w+)/g)].map((m) => [m[1]!, pathParamSchemas[m[1]!]])),
});
const pagingQuery = {
  limit: { type: "integer", minimum: 1, maximum: 10000, default: 1000 },
  cursor: { type: "string", maxLength: 64 },
} as const;

function paginate<T>(items: T[], query: Record<string, any>) {
  const limit = Number(query.limit ?? 1000);
  let offset = 0;
  if (query.cursor !== undefined) {
    const decoded = Buffer.from(String(query.cursor), "base64url").toString();
    offset = /^\d+$/.test(decoded) ? Number(decoded) : -1;
    if (offset < 0) throw new ValidationError("cursor is invalid");
  }
  const next = offset + limit;
  return {
    items: items.slice(offset, next),
    nextCursor: next < items.length ? Buffer.from(String(next)).toString("base64url") : null,
  };
}

function parseInstant(name: string, v: unknown): number | null {
  if (v === undefined) return null;
  const s = String(v);
  const t = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s) ? Date.parse(s) : NaN;
  if (Number.isNaN(t)) throw new ValidationError(`${name} must be ISO 8601 with an offset, e.g. 2026-11-30T00:00:00+05:30`);
  return t;
}

/** Runs a read loop: call `method` until the SDK returns false; each row is the `out` array. */
async function readAll(ctx: Ctx, prepare: [string, Arg[]], method: string, args: Arg[]): Promise<unknown[][]> {
  await ctx.must(prepare[0], prepare[1]);
  const rows: unknown[][] = [];
  // shortcut: 1M-row cap guards a runaway device; raise if a site really has more
  for (let i = 0; i < 1_000_000; i++) {
    const r = await ctx.call(method, args);
    if (r.ret === false) break;
    rows.push(r.out);
  }
  return rows;
}

const mn = (c: Ctx) => I(c.device.machineNumber);

const userRow = (o: unknown[]) => ({ enrollNumber: o[1], name: o[2], privilege: o[4], enabled: o[5] });

const userBody = {
  type: "object",
  additionalProperties: false,
  properties: {
    enrollNumber: { type: "string", pattern: "^[0-9A-Za-z]{1,24}$" },
    name: { type: "string", maxLength: 24 },
    password: { type: "string", maxLength: 8 },
    privilege: { type: "integer", enum: [0, 1, 2, 3] },
    enabled: { type: "boolean" },
    cardNumber: { type: "string", maxLength: 20 },
  },
} as const;

// SSR_GetUserInfo reads an SDK-side cache that only ReadAllUserID refreshes (a deleted user stays "found"
// otherwise; verified on the MB20). Cost: one table read per lookup.
async function lookupUser(ctx: Ctx, enroll: string) {
  await ctx.must("ReadAllUserID", [mn(ctx)]);
  return ctx.call("SSR_GetUserInfo", [mn(ctx), I(enroll), O("bstr"), O("bstr"), O("i32"), O("bool")]);
}

async function loadUser(ctx: Ctx, enroll: string) {
  const r = await lookupUser(ctx, enroll);
  if (r.ret === false) throw new NotFoundError(`User ${enroll} not found on device ${ctx.device.id}`);
  return { name: r.out[2] as string, password: r.out[3] as string, privilege: r.out[4] as number, enabled: r.out[5] as boolean };
}
export const routes: Route[] = [
  {
    id: "device-status", method: "GET", path: "/devices/:id/status", tag: "device", scope: "read",
    summary: "Counts and capacities (user, fingerprint, operation-log, attendance)",
    async handler(c) {
      // GetDeviceStatus codes verified on the real device: 2 users, 3 fingerprints, 5 op logs, 6 attendance, 7/8/9 capacities
      const get = async (code: number) => (await c.must("GetDeviceStatus", [mn(c), I(code), O("i32")])).out[2] as number;
      return {
        body: {
          connected: true,
          usersCount: await get(2),
          fingerprintsCount: await get(3),
          operationLogsCount: await get(5),
          attendanceCount: await get(6),
          fingerprintsCapacity: await get(7),
          usersCapacity: await get(8),
          attendanceCapacity: await get(9),
        },
      };
    },
  },
  {
    id: "device-info", method: "GET", path: "/devices/:id/info", tag: "device", scope: "read",
    summary: "Serial number, firmware, platform, MAC, SDK version",
    async handler(c) {
      const s = async (m: string, withMachine = true) =>
        (await c.must(m, withMachine ? [mn(c), O("bstr")] : [O("bstr")])).out[withMachine ? 1 : 0] as string;
      return {
        body: {
          serialNumber: await s("GetSerialNumber"),
          productCode: await s("GetProductCode"),
          firmwareVersion: await s("GetFirmwareVersion"),
          platform: await s("GetPlatform"),
          mac: await s("GetDeviceMAC"),
          sdkVersion: await s("GetSDKVersion", false),
        },
      };
    },
  },
  {
    id: "device-time-get", method: "GET", path: "/devices/:id/time", tag: "device", scope: "read",
    summary: "Device clock as ISO 8601 with the device's UTC offset",
    async handler(c) {
      const r = await c.must("GetDeviceTime", [mn(c), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32")]);
      const [y, mo, d, h, mi, s] = r.out.slice(1) as number[];
      return { body: { timestamp: wallToIso({ y: y!, mo: mo!, d: d!, h: h!, mi: mi!, s: s! }, c.device.timezone) } };
    },
  },
  {
    id: "device-time-set", method: "PUT", path: "/devices/:id/time", tag: "device", scope: "write",
    summary: "Set the device clock (default: now)",
    schema: { body: { type: "object", additionalProperties: false, properties: { timestamp: str } } },
    async handler(c) {
      const t = parseInstant("timestamp", c.body.timestamp) ?? Date.now();
      const w = instantToWall(t, c.device.timezone);
      await c.must("SetDeviceTime2", [mn(c), I(w.y), I(w.mo), I(w.d), I(w.h), I(w.mi), I(w.s)]);
      return { body: { timestamp: wallToIso(w, c.device.timezone) } };
    },
  },
  {
    id: "device-enable", method: "PUT", path: "/devices/:id/enabled", tag: "device", scope: "admin",
    summary: "Enable or disable the device keypad/sensor",
    schema: { body: { type: "object", required: ["enabled"], additionalProperties: false, properties: { enabled: { type: "boolean" } } } },
    async handler(c) {
      await c.must("EnableDevice", [mn(c), I(Boolean(c.body.enabled))]);
      return { body: { enabled: Boolean(c.body.enabled) } };
    },
  },
  {
    id: "device-restart", method: "POST", path: "/devices/:id/restart", tag: "device", scope: "admin", destructive: true,
    summary: "Restart the device (202; the worker session is lost)",
    async handler(c) {
      await c.must("RestartDevice", [mn(c)]);
      return { status: 202, body: { message: "restart requested" } };
    },
  },
  {
    id: "attendance-list", method: "GET", path: "/devices/:id/attendance", tag: "attendance", scope: "read",
    summary: "Attendance punches, oldest first. Filtering is applied after reading the whole table.",
    schema: { querystring: { type: "object", additionalProperties: false, properties: { since: str, until: str, ...pagingQuery } } },
    async handler(c) {
      const since = parseInstant("since", c.query.since);
      const until = parseInstant("until", c.query.until);
      const rows = await readAll(c, ["ReadGeneralLogData", [mn(c)]], "SSR_GetGeneralLogData", [mn(c), O("bstr"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32")]);
      const tz = c.device.timezone;
      const recs = rows
        .map((o) => {
          const wall = { y: o[4] as number, mo: o[5] as number, d: o[6] as number, h: o[7] as number, mi: o[8] as number, s: o[9] as number };
          return { at: wallToInstant(wall, tz), rec: { enrollNumber: o[1], timestamp: wallToIso(wall, tz), verifyMode: o[2], inOutMode: o[3], workCode: o[10] } };
        })
        .filter((x) => (since === null || x.at >= since) && (until === null || x.at < until))
        .sort((a, b) => a.at - b.at);
      const page = paginate(recs.map((x) => x.rec), c.query);
      return { body: { records: page.items, nextCursor: page.nextCursor } };
    },
  },
  {
    id: "attendance-clear", method: "DELETE", path: "/devices/:id/attendance", tag: "attendance", scope: "admin", destructive: true,
    summary: "Erase ALL attendance records on the device (irreversible)",
    async handler(c) {
      await c.must("ClearGLog", [mn(c)]);
      return { status: 204 };
    },
  },
  {
    id: "users-list", method: "GET", path: "/devices/:id/users", tag: "users", scope: "read",
    summary: "Enrolled users (passwords never returned)",
    schema: { querystring: { type: "object", additionalProperties: false, properties: { includeCard: { type: "boolean", default: false }, ...pagingQuery } } },
    async handler(c) {
      await c.must("ReadAllUserID", [mn(c)]);
      const users: Record<string, unknown>[] = [];
      for (let i = 0; i < 1_000_000; i++) {
        const r = await c.call("SSR_GetAllUserInfo", [mn(c), O("bstr"), O("bstr"), O("bstr"), O("i32"), O("bool")]);
        if (r.ret === false) break;
        const u: Record<string, unknown> = userRow(r.out);
        // GetStrCardNumber returns the card of the user most recently read by SSR_GetAllUserInfo
        if (c.query.includeCard) u.cardNumber = (await c.call("GetStrCardNumber", [O("bstr")])).out[0];
        users.push(u);
      }
      const page = paginate(users, c.query);
      return { body: { users: page.items, nextCursor: page.nextCursor } };
    },
  },
  {
    id: "users-get", method: "GET", path: "/devices/:id/users/:enrollNumber", tag: "users", scope: "read",
    summary: "One user (404 if absent)",
    async handler(c) {
      const u = await loadUser(c, c.params.enrollNumber!);
      return { body: { enrollNumber: c.params.enrollNumber, name: u.name, privilege: u.privilege, enabled: u.enabled } };
    },
  },
  {
    id: "users-create", method: "POST", path: "/devices/:id/users", tag: "users", scope: "write",
    summary: "Create a user (409 if the enroll number exists)",
    schema: { body: { ...userBody, required: ["enrollNumber", "name"] } },
    async handler(c) {
      const b = c.body;
      const exists = (await lookupUser(c, b.enrollNumber)).ret !== false;
      if (exists) throw new ConflictError(`User ${b.enrollNumber} already exists`);
      // the card must be staged BEFORE SSR_SetUserInfo; it attaches to the user being written
      if (b.cardNumber !== undefined) await c.must("SetStrCardNumber", [I(b.cardNumber)]);
      await c.must("SSR_SetUserInfo", [mn(c), I(b.enrollNumber), I(b.name), I(b.password ?? ""), I(b.privilege ?? 0), I(b.enabled ?? true)]);
      return {
        status: 201,
        headers: { Location: `/v1/devices/${c.device.id}/users/${b.enrollNumber}` },
        body: { enrollNumber: b.enrollNumber, name: b.name, privilege: b.privilege ?? 0, enabled: b.enabled ?? true },
      };
    },
  },
  {
    id: "users-update", method: "PUT", path: "/devices/:id/users/:enrollNumber", tag: "users", scope: "write",
    summary: "Update a user; omitted fields keep their current value",
    schema: { body: { ...userBody, properties: { name: userBody.properties.name, password: userBody.properties.password, privilege: userBody.properties.privilege, enabled: userBody.properties.enabled, cardNumber: userBody.properties.cardNumber } } },
    async handler(c) {
      const cur = await loadUser(c, c.params.enrollNumber!);
      const b = c.body;
      if (b.cardNumber !== undefined) await c.must("SetStrCardNumber", [I(b.cardNumber)]);
      const next = { name: b.name ?? cur.name, password: b.password ?? cur.password, privilege: b.privilege ?? cur.privilege, enabled: b.enabled ?? cur.enabled };
      await c.must("SSR_SetUserInfo", [mn(c), I(c.params.enrollNumber!), I(next.name), I(next.password), I(next.privilege), I(next.enabled)]);
      return { body: { enrollNumber: c.params.enrollNumber, name: next.name, privilege: next.privilege, enabled: next.enabled } };
    },
  },
  {
    id: "users-delete", method: "DELETE", path: "/devices/:id/users/:enrollNumber", tag: "users", scope: "admin", destructive: true,
    summary: "Delete the user and all of their fingerprints/card/password",
    async handler(c) {
      await loadUser(c, c.params.enrollNumber!);
      // backup number 12 = the whole user; 0-9 would only delete one fingerprint
      await c.must("SSR_DeleteEnrollDataExt", [mn(c), I(c.params.enrollNumber!), I(12)]);
      return { status: 204 };
    },
  },
  {
    id: "templates-get", method: "GET", path: "/devices/:id/users/:enrollNumber/templates/:fingerIndex", tag: "templates", scope: "read", experimental: true,
    summary: "Fingerprint template as base64 text (experimental: not yet verified on hardware)",
    async handler(c) {
      const r = await c.call("GetUserTmpExStr", [mn(c), I(c.params.enrollNumber!), I(Number(c.params.fingerIndex)), O("i32"), O("bstr"), O("i32")]);
      if (r.ret === false) throw new NotFoundError(`No fingerprint ${c.params.fingerIndex} for user ${c.params.enrollNumber}`);
      return { body: { enrollNumber: c.params.enrollNumber, fingerIndex: Number(c.params.fingerIndex), flag: r.out[3], templateBase64: r.out[4], length: r.out[5] } };
    },
  },
  {
    id: "templates-put", method: "PUT", path: "/devices/:id/users/:enrollNumber/templates/:fingerIndex", tag: "templates", scope: "write", experimental: true,
    summary: "Write a fingerprint template (experimental: not yet verified on hardware)",
    schema: { body: { type: "object", required: ["templateBase64"], additionalProperties: false, properties: { templateBase64: { type: "string", minLength: 1 }, flag: { type: "integer", default: 1 } } } },
    async handler(c) {
      await loadUser(c, c.params.enrollNumber!);
      await c.must("SetUserTmpExStr", [mn(c), I(c.params.enrollNumber!), I(Number(c.params.fingerIndex)), I(c.body.flag ?? 1), I(c.body.templateBase64)]);
      return { body: { enrollNumber: c.params.enrollNumber, fingerIndex: Number(c.params.fingerIndex), ok: true } };
    },
  },
  {
    id: "operation-logs-list", method: "GET", path: "/devices/:id/operation-logs", tag: "logs", scope: "read",
    summary: "Device operation (admin) log, oldest first",
    schema: { querystring: { type: "object", additionalProperties: false, properties: { ...pagingQuery } } },
    async handler(c) {
      const outs = Array.from({ length: 12 }, () => O("i32"));
      const rows = await readAll(c, ["ReadSuperLogData", [mn(c)]], "GetSuperLogData", [mn(c), ...outs]);
      const tz = c.device.timezone;
      const recs = rows
        .map((o) => ({ y: o[8] as number, mo: o[9] as number, d: o[10] as number, h: o[11] as number, mi: o[12] as number, o }))
        .filter((x) => x.y >= 2000 && x.mo >= 1 && x.mo <= 12 && x.d >= 1)
        .map((x) => {
          const wall = { y: x.y, mo: x.mo, d: x.d, h: x.h, mi: x.mi, s: 0 };
          return { at: wallToInstant(wall, tz), rec: { timestamp: wallToIso(wall, tz), operation: x.o[6], adminEnrollNumber: x.o[2], params: [x.o[4], x.o[5], x.o[7], x.o[3]] } };
        })
        .sort((a, b) => a.at - b.at);
      const page = paginate(recs.map((x) => x.rec), c.query);
      return { body: { records: page.items, nextCursor: page.nextCursor } };
    },
  },
];

function mapPoolError(err: unknown, deviceId: string): never {
  if (err instanceof ProblemError) throw err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/timeout/i.test(msg)) throw new RequestTimeoutError(`Device ${deviceId}: ${msg}`);
  throw new DeviceUnreachableError(`Device ${deviceId}: ${msg}`);
}

export async function setupResourceRoutes(
  app: FastifyInstance,
  registry: Map<string, Device>,
  pool: DevicePool,
  config: Config
): Promise<void> {
  for (const r of routes) {
    const handler = async (req: FastifyRequest, reply: any) => {
      const params = req.params as Record<string, string>;
      const device = registry.get(params.id!);
      if (!device) throw new NotFoundError(`Device not found: ${params.id}`);
      if (r.destructive) assertDestructiveAllowed(config, req.headers["x-confirm"], device.id, r.summary);
      const call = async (method: string, args: Arg[]): Promise<CallResult> => {
        try {
          return await pool.call(device.id, method, args);
        } catch (e) {
          return mapPoolError(e, device.id);
        }
      };
      const ctx: Ctx = {
        device,
        params,
        query: (req.query ?? {}) as Record<string, any>,
        body: (req.body ?? {}) as Record<string, any>,
        call,
        async must(method, args) {
          const res = await call(method, args);
          if (res.ret === false) throw new DeviceRejectedError(`Device ${device.id} rejected ${method}`);
          return res;
        },
      };
      const out = await r.handler(ctx);
      for (const [k, v] of Object.entries(out.headers ?? {})) reply.header(k, v);
      reply.status(out.status ?? 200);
      return out.status === 204 ? reply.send() : out.body;
    };
    app.route({
      method: r.method,
      url: `/v1${r.path}`,
      preHandler: requireScope(r.scope),
      schema: {
        tags: [r.tag],
        summary: r.summary,
        security: [{ bearer: [] }],
        params: paramsFor(r.path),
        ...r.schema,
        ...({ "x-destructive": r.destructive ?? false, "x-experimental": r.experimental ?? false } as object),
      } as any,
      handler,
    });
  }
}
