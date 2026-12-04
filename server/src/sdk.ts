// Shared SDK-call plumbing: argument builders, the per-device caller, and table-read loops.
// Used by the REST routes and by the push loop, so both talk to the device exactly the same way.
import type { Device } from "./registry.js";
import type { DevicePool } from "./worker/DevicePool.js";
import { DeviceRejectedError, DeviceUnreachableError, ProblemError, RequestTimeoutError } from "./errors.js";

export type Arg = { in: string | number | boolean } | { out: "bstr" | "i32" | "bool" | "f64" };
export interface CallResult {
  ret: unknown;
  out: unknown[];
}
export interface Caller {
  /** Raw SDK call. Never throws on `ret:false`; use `must` for that. */
  call(method: string, args: Arg[]): Promise<CallResult>;
  /** SDK call that must return true. */
  must(method: string, args: Arg[]): Promise<CallResult>;
}

/** Which table an empty-tolerance guard applies to. `GetDeviceStatus` codes, verified on the real MB20. */
export type TableCode = 2 | 3 | 5 | 6; // 2 users, 3 fingerprints, 5 operation logs, 6 attendance
export interface EmptyGuard {
  machineNumber: number;
  code: TableCode;
}

export const I = (v: string | number | boolean): Arg => ({ in: v });
export const O = (t: "bstr" | "i32" | "bool" | "f64"): Arg => ({ out: t });

function mapPoolError(err: unknown, deviceId: string): never {
  if (err instanceof ProblemError) throw err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/timeout/i.test(msg)) throw new RequestTimeoutError(`Device ${deviceId}: ${msg}`);
  throw new DeviceUnreachableError(`Device ${deviceId}: ${msg}`);
}

/** Calls one device through the pool (serialized per device), translating pool failures to problem errors. */
export function makeCaller(pool: DevicePool, device: Device): Caller {
  const call = async (method: string, args: Arg[]): Promise<CallResult> => {
    try {
      return await pool.call(device.id, method, args);
    } catch (e) {
      return mapPoolError(e, device.id);
    }
  };
  return {
    call,
    async must(method, args) {
      const res = await call(method, args);
      if (res.ret === false) throw new DeviceRejectedError(`Device ${device.id} rejected ${method}`);
      return res;
    },
  };
}

/** Row count of a device table via `GetDeviceStatus`; null when the device refuses the probe itself. */
export async function rowCount(c: Caller, empty: EmptyGuard): Promise<number | null> {
  const r = await c.call("GetDeviceStatus", [I(empty.machineNumber), I(empty.code), O("i32")]);
  return r.ret === false ? null : (r.out[2] as number);
}

/**
 * `must`, except a `false` is tolerated when the table the call opens is EMPTY.
 * Device quirk (verified on SN EUF7262500190, fw Ver 6.60): the table-read entry points `ReadGeneralLogData`
 * and `ReadAllUserID` return false on an empty table — so "0 records" was surfacing as a 502 rejection.
 * Only a `false` with a non-zero count (or a failed count probe) is a real rejection.
 */
export async function mustAllowEmpty(c: Caller, method: string, args: Arg[], empty: EmptyGuard): Promise<void> {
  try {
    await c.must(method, args);
  } catch (e) {
    if (e instanceof DeviceRejectedError && (await rowCount(c, empty)) === 0) return;
    throw e;
  }
}

/**
 * Runs a read loop: call `method` until the SDK returns false; each row is the `out` array.
 * Pass `empty` for firmware that returns false from `prepare` when the table is empty (see mustAllowEmpty).
 */
export async function readAll(
  c: Caller,
  prepare: [string, Arg[]],
  method: string,
  args: Arg[],
  empty?: EmptyGuard
): Promise<unknown[][]> {
  if (empty) await mustAllowEmpty(c, prepare[0], prepare[1], empty);
  else await c.must(prepare[0], prepare[1]);
  const rows: unknown[][] = [];
  // shortcut: 1M-row cap guards a runaway device; raise if a site really has more
  for (let i = 0; i < 1_000_000; i++) {
    const r = await c.call(method, args);
    if (r.ret === false) break;
    rows.push(r.out);
  }
  return rows;
}
