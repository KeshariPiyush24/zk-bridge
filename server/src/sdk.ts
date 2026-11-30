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

/** Runs a read loop: call `method` until the SDK returns false; each row is the `out` array. */
export async function readAll(c: Caller, prepare: [string, Arg[]], method: string, args: Arg[]): Promise<unknown[][]> {
  await c.must(prepare[0], prepare[1]);
  const rows: unknown[][] = [];
  // shortcut: 1M-row cap guards a runaway device; raise if a site really has more
  for (let i = 0; i < 1_000_000; i++) {
    const r = await c.call(method, args);
    if (r.ret === false) break;
    rows.push(r.out);
  }
  return rows;
}
