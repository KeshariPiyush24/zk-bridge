// Attendance reads shared by GET /attendance and the push loop.
import type { Device } from "./registry.js";
import { type Caller, I, O, readAll } from "./sdk.js";
import { wallToInstant, wallToIso } from "./time.js";

export interface Punch {
  /** Epoch ms of the punch (device wall time interpreted in the device's zone). */
  at: number;
  enrollNumber: string;
  /** ISO 8601 with the device's UTC offset. */
  timestamp: string;
  verifyMode: number;
  inOutMode: number;
  workCode: number;
}

const mn = (d: Device) => I(d.machineNumber);

/** Reads the whole attendance table, oldest first (stable for equal timestamps). */
export async function readPunches(c: Caller, device: Device): Promise<Punch[]> {
  const rows = await readAll(
    c,
    ["ReadGeneralLogData", [mn(device)]],
    "SSR_GetGeneralLogData",
    [
      mn(device), O("bstr"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"),
    ],
    // an empty attendance table answers false to ReadGeneralLogData; that is 0 punches, not a rejection
    { machineNumber: device.machineNumber, code: 6 }
  );
  return rows
    .map((o, i) => {
      const wall = { y: o[4] as number, mo: o[5] as number, d: o[6] as number, h: o[7] as number, mi: o[8] as number, s: o[9] as number };
      const p: Punch = {
        at: wallToInstant(wall, device.timezone),
        enrollNumber: String(o[1]),
        timestamp: wallToIso(wall, device.timezone),
        verifyMode: o[2] as number,
        inOutMode: o[3] as number,
        workCode: o[10] as number,
      };
      return { p, i };
    })
    .sort((a, b) => a.p.at - b.p.at || a.i - b.i)
    .map((x) => x.p);
}

/** Cheap change detector: number of attendance records on the device (GetDeviceStatus code 6). */
export async function readAttendanceCount(c: Caller, device: Device): Promise<number> {
  return (await c.must("GetDeviceStatus", [mn(device), I(6), O("i32")])).out[2] as number;
}

export async function readSerial(c: Caller, device: Device): Promise<string> {
  return (await c.must("GetSerialNumber", [mn(device), O("bstr")])).out[1] as string;
}

/** Device clock as epoch ms. */
export async function readDeviceNow(c: Caller, device: Device): Promise<number> {
  const r = await c.must("GetDeviceTime", [mn(device), O("i32"), O("i32"), O("i32"), O("i32"), O("i32"), O("i32")]);
  const [y, mo, d, h, mi, s] = r.out.slice(1) as number[];
  return wallToInstant({ y: y!, mo: mo!, d: d!, h: h!, mi: mi!, s: s! }, device.timezone);
}
