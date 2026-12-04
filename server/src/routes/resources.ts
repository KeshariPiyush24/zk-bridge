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
  NotFoundError,
  ValidationError,
} from "../errors.js";
import { instantToWall, wallToInstant, wallToIso } from "../time.js";
import { type Caller, I, O, makeCaller, mustAllowEmpty, readAll } from "../sdk.js";
import { readPunches } from "../attendance.js";

interface Ctx extends Caller {
  device: Device;
  query: Record<string, any>;
  body: Record<string, any>;
  params: Record<string, string>;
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

const mn = (c: Ctx) => I(c.device.machineNumber);
/** GetDeviceStatus guards for firmware that answers false to a table-read entry point on an EMPTY table. */
const usersGuard = (c: Ctx) => ({ machineNumber: c.device.machineNumber, code: 2 as const });
const opLogGuard = (c: Ctx) => ({ machineNumber: c.device.machineNumber, code: 5 as const });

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
// otherwise; verified on the MB20). Cost: one table read per lookup. An empty user table answers false to
// ReadAllUserID (see mustAllowEmpty), and SSR_GetUserInfo then returns false -> 404.
async function lookupUser(ctx: Ctx, enroll: string) {
  await mustAllowEmpty(ctx, "ReadAllUserID", [mn(ctx)], usersGuard(ctx));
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
      const recs = (await readPunches(c, c.device))
        .filter((p) => (since === null || p.at >= since) && (until === null || p.at < until))
        .map(({ at: _at, ...rec }) => ({ at: _at, rec }));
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
      await mustAllowEmpty(c, "ReadAllUserID", [mn(c)], usersGuard(c));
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
    id: "templates-get", method: "GET", path: "/devices/:id/users/:enrollNumber/templates/:fingerIndex", tag: "templates", scope: "read",
    summary: "Fingerprint template as base64 text",
    async handler(c) {
      const r = await c.call("GetUserTmpExStr", [mn(c), I(c.params.enrollNumber!), I(Number(c.params.fingerIndex)), O("i32"), O("bstr"), O("i32")]);
      if (r.ret === false) throw new NotFoundError(`No fingerprint ${c.params.fingerIndex} for user ${c.params.enrollNumber}`);
      return { body: { enrollNumber: c.params.enrollNumber, fingerIndex: Number(c.params.fingerIndex), flag: r.out[3], templateBase64: r.out[4], length: r.out[5] } };
    },
  },
  {
    id: "templates-put", method: "PUT", path: "/devices/:id/users/:enrollNumber/templates/:fingerIndex", tag: "templates", scope: "write",
    summary: "Write a fingerprint template",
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
      const rows = await readAll(c, ["ReadSuperLogData", [mn(c)]], "GetSuperLogData", [mn(c), ...outs], opLogGuard(c));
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
  {
    id: "doors-list", method: "GET", path: "/devices/:id/doors", tag: "doors", scope: "read",
    summary: "Read unlock groups (door access control)",
    async handler(c) {
      const r = await c.call("GetDoors", [mn(c), O("bstr")]);
      return { body: { doors: r.ret !== false ? String(r.out[1] || "") : "" } };
    },
  },
  {
    id: "doors-set", method: "PUT", path: "/devices/:id/doors", tag: "doors", scope: "write",
    summary: "Set unlock groups",
    schema: { body: { type: "object", required: ["doors"], additionalProperties: false, properties: { doors: { type: "string" } } } },
    async handler(c) {
      await c.must("SetDoors", [mn(c), I(c.body.doors)]);
      return { body: { doors: c.body.doors } };
    },
  },
  {
    id: "doors-state", method: "GET", path: "/devices/:id/doors/state", tag: "doors", scope: "read",
    summary: "Door sensor state",
    async handler(c) {
      const r = await c.call("GetDoorsStatus", [mn(c), O("i32")]);
      return { body: { state: r.ret !== false ? (r.out[1] as number) : null } };
    },
  },
  {
    id: "bells-list", method: "GET", path: "/devices/:id/bells", tag: "bells", scope: "read",
    summary: "Get bell schedule",
    async handler(c) {
      const r = await c.call("GetBells", [mn(c), O("bstr")]);
      return { body: { bells: r.ret !== false ? String(r.out[1] || "") : "" } };
    },
  },
  {
    id: "bells-set", method: "PUT", path: "/devices/:id/bells", tag: "bells", scope: "write",
    summary: "Set bell schedule",
    schema: { body: { type: "object", required: ["bells"], additionalProperties: false, properties: { bells: { type: "string" } } } },
    async handler(c) {
      await c.must("SetBells", [mn(c), I(c.body.bells)]);
      return { body: { bells: c.body.bells } };
    },
  },
  {
    id: "holidays-list", method: "GET", path: "/devices/:id/holidays", tag: "holidays", scope: "read",
    summary: "Get holiday schedule",
    async handler(c) {
      const r = await c.call("GetHolidays", [mn(c), O("bstr")]);
      return { body: { holidays: r.ret !== false ? String(r.out[1] || "") : "" } };
    },
  },
  {
    id: "holidays-set", method: "PUT", path: "/devices/:id/holidays", tag: "holidays", scope: "write",
    summary: "Set holiday schedule",
    schema: { body: { type: "object", required: ["holidays"], additionalProperties: false, properties: { holidays: { type: "string" } } } },
    async handler(c) {
      await c.must("SetHolidays", [mn(c), I(c.body.holidays)]);
      return { body: { holidays: c.body.holidays } };
    },
  },
  {
    id: "settings-get", method: "GET", path: "/devices/:id/settings", tag: "settings", scope: "read",
    summary: "Get system option by key",
    schema: { querystring: { type: "object", required: ["key"], additionalProperties: false, properties: { key: { type: "string", minLength: 1 } } } },
    async handler(c) {
      if (!c.query.key) throw new ValidationError("key is required");
      const r = await c.call("GetSysOption", [mn(c), I(String(c.query.key)), O("bstr")]);
      if (r.ret === false) throw new NotFoundError(`Setting ${c.query.key} not found on device ${c.device.id}`);
      return { body: { key: c.query.key, value: r.out[2] as string } };
    },
  },
  {
    id: "settings-set", method: "PUT", path: "/devices/:id/settings", tag: "settings", scope: "write",
    summary: "Set system option (key+value in body)",
    schema: { body: { type: "object", required: ["key", "value"], additionalProperties: false, properties: { key: { type: "string", minLength: 1 }, value: { type: "string" } } } },
    async handler(c) {
      await c.must("SetSysOption", [mn(c), I(c.body.key), I(c.body.value)]);
      return { body: { key: c.body.key, value: c.body.value } };
    },
  },
  {
    id: "factory-reset", method: "POST", path: "/devices/:id/factory-reset", tag: "control", scope: "admin", destructive: true,
    summary: "Factory reset the device (irreversible)",
    async handler(c) {
      await c.must("ClearData", [mn(c)]);
      return { status: 204 };
    },
  },
  {
    id: "firmware-update", method: "POST", path: "/devices/:id/firmware", tag: "control", scope: "admin", destructive: true,
    summary: "Update device firmware via multipart upload",
    async handler(c) {
      // Placeholder: firmware multipart handling would be in the route registration
      // For now, calling a stub method
      await c.must("UpdateFirmware", [mn(c), I("")]);
      return { status: 202, body: { message: "firmware update requested" } };
    },
  },
  {
    id: "template-delete", method: "DELETE", path: "/devices/:id/users/:enrollNumber/templates/:fingerIndex", tag: "templates", scope: "admin", destructive: true,
    summary: "Delete a single fingerprint template",
    async handler(c) {
      await loadUser(c, c.params.enrollNumber!);
      await c.must("DelUserTmp", [mn(c), I(c.params.enrollNumber!), I(Number(c.params.fingerIndex))]);
      return { status: 204 };
    },
  },
  {
    id: "sms-get", method: "GET", path: "/devices/:id/sms", tag: "sms", scope: "read",
    summary: "Get SMS configuration",
    async handler(c) {
      const r = await c.call("GetSMS", [mn(c), O("bstr"), O("bstr")]);
      return { body: { receiver: r.ret !== false ? (r.out[1] as string) : "", message: r.ret !== false ? (r.out[2] as string) : "" } };
    },
  },
  {
    id: "sms-set", method: "POST", path: "/devices/:id/sms", tag: "sms", scope: "write",
    summary: "Set SMS receiver and message",
    schema: { body: { type: "object", required: ["receiver", "message"], additionalProperties: false, properties: { receiver: { type: "string", minLength: 1 }, message: { type: "string" } } } },
    async handler(c) {
      await c.must("SetSMS", [mn(c), I(c.body.receiver), I(c.body.message)]);
      return { status: 201, body: { receiver: c.body.receiver, message: c.body.message } };
    },
  },
  {
    id: "sms-delete", method: "DELETE", path: "/devices/:id/sms", tag: "sms", scope: "admin", destructive: true,
    summary: "Delete SMS configuration",
    async handler(c) {
      await c.must("DeleteSMS", [mn(c)]);
      return { status: 204 };
    },
  },
  {
    id: "power-off", method: "POST", path: "/devices/:id/power-off", tag: "control", scope: "admin", destructive: true,
    summary: "Power off the device",
    async handler(c) {
      await c.must("PowerOffDevice", [mn(c)]);
      return { status: 202, body: { message: "power off requested" } };
    },
  },
  {
    id: "attendance-range-delete", method: "DELETE", path: "/devices/:id/attendance-range", tag: "attendance", scope: "admin", destructive: true,
    summary: "Delete attendance records in a date range (since inclusive, until exclusive)",
    schema: { querystring: { type: "object", additionalProperties: false, properties: { since: str, until: str } } },
    async handler(c) {
      const since = parseInstant("since", c.query.since);
      const until = parseInstant("until", c.query.until);
      if (since === null || until === null) throw new ValidationError("since and until are required");
      const sinceWall = instantToWall(since, c.device.timezone);
      const untilWall = instantToWall(until, c.device.timezone);
      await c.must("DeleteAttlogBetweenTheDate", [
        mn(c),
        I(sinceWall.y), I(sinceWall.mo), I(sinceWall.d), I(sinceWall.h), I(sinceWall.mi), I(sinceWall.s),
        I(untilWall.y), I(untilWall.mo), I(untilWall.d), I(untilWall.h), I(untilWall.mi), I(untilWall.s),
      ]);
      return { status: 204 };
    },
  },
  {
    id: "users-import-csv", method: "POST", path: "/devices/:id/users-import", tag: "users", scope: "write",
    summary: "Bulk import users from CSV (EmployeeCode, EmployeeName, CardNumber)",
    async handler(c) {
      // CSV parsing and bulk import logic
      const csv = c.body.csv as string || "";
      const lines = csv.trim().split("\n").filter(Boolean);
      const errors: { row: number; error: string }[] = [];
      let imported = 0, updated = 0;
      
      // Skip header if present
      let startIdx = 0;
      if (lines.length > 0) {
        const header = lines[0].split(",").map((x) => x.trim().toLowerCase());
        if (header.includes("employeecode") || header.includes("employeename")) startIdx = 1;
      }
      
      for (let i = startIdx; i < lines.length; i++) {
        try {
          const parts = lines[i].split(",").map((x) => x.trim());
          if (parts.length < 2) continue;
          const enrollNumber = parts[0];
          const name = parts[1];
          const cardNumber = parts.length > 2 ? parts[2] : undefined;
          
          if (!enrollNumber || !name) {
            errors.push({ row: i + 1, error: "Missing enrollNumber or name" });
            continue;
          }
          
          const exists = (await c.call("SSR_GetUserInfo", [mn(c), I(enrollNumber), O("bstr"), O("bstr"), O("i32"), O("bool")])).ret !== false;
          
          if (cardNumber) await c.must("SetStrCardNumber", [I(cardNumber)]);
          await c.must("SSR_SetUserInfo", [mn(c), I(enrollNumber), I(name), I(""), I(0), I(true)]);
          
          if (exists) updated++; else imported++;
        } catch (e) {
          errors.push({ row: i + 1, error: e instanceof Error ? e.message : String(e) });
        }
      }
      
      return { status: 201, body: { imported, updated, errors, totalProcessed: imported + updated + errors.length } };
    },
  },

];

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
      const ctx: Ctx = {
        device,
        params,
        query: (req.query ?? {}) as Record<string, any>,
        body: (req.body ?? {}) as Record<string, any>,
        ...makeCaller(pool, device),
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
