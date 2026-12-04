#!/usr/bin/env node
// Fake worker speaking docs/CONTRACT.md, modelled on the real MB20 (verified outputs). In-memory, deterministic.
// env: FAKE_DELAY_MS, FAKE_SLOW_METHOD, FAKE_CRASH_AFTER (calls before exit), FAKE_LOG (file; every call appended as JSON), FAKE_EMPTY=1 (no punches), FAKE_NO_USERS=1 (no users), FAKE_REJECT_READS=1 (table-read entry points refuse even with rows present)
import readline from "readline";
import fs from "fs";

const delayMs = Number(process.env.FAKE_DELAY_MS || 0);
const crashAfter = process.env.FAKE_CRASH_AFTER ? Number(process.env.FAKE_CRASH_AFTER) : Infinity;
const logFile = process.env.FAKE_LOG;
const slowMethod = process.env.FAKE_SLOW_METHOD; // delay only this method (default: all)
// the real device answers false to ReadGeneralLogData / ReadAllUserID when that table is EMPTY (verified on
// SN EUF7262500190); FAKE_REJECT_READS forces the false WITH rows present, i.e. a genuine rejection
const rejectReads = Boolean(process.env.FAKE_REJECT_READS);
let calls = 0;

const state = {
  users: process.env.FAKE_NO_USERS
    ? []
    : [
        { id: "1", name: "Piyush", password: "", privilege: 3, enabled: true, card: "0" },
        { id: "2", name: "A", password: "", privilege: 0, enabled: true, card: "123456" },
        { id: "3", name: "D", password: "", privilege: 0, enabled: true, card: "0" },
      ],
  punches: process.env.FAKE_EMPTY
    ? []
    : [
        ["2", 1, 255, 2026, 11, 30, 18, 3, 0, 0],
        ["1", 1, 255, 2026, 11, 30, 18, 3, 13, 0],
        ["1", 1, 255, 2026, 11, 30, 18, 6, 25, 0],
        ["3", 1, 255, 2026, 11, 30, 18, 7, 20, 0],
        ["1", 1, 255, 2026, 12, 1, 0, 30, 0, 0],
      ],
  opLogs: [
    [1, 0, 0, 0, 0, 13, 0, 2026, 11, 26, 11, 47],
    [1, 0, 0, 0, 0, 4, 0, 2026, 11, 26, 11, 48],
  ],
  status: { 2: null, 3: 3, 5: 99, 6: null, 7: 2000, 8: 1000, 9: 50000 }, // 2 (users) and 6 (attendance) track their tables
  cursors: {},
  current: null,
  cache: null, // SSR_GetUserInfo cache: refreshed only by ReadAllUserID; delete does not touch it (as on the real device)
};
state.cache = state.users.map((u) => ({ ...u }));

function reply(id, args, ret, outs = []) {
  let k = 0;
  const out = args.map((a) => (a && "out" in a ? (outs[k++] ?? (a.out === "bstr" ? "" : a.out === "bool" ? false : 0)) : null));
  return { id, ok: true, ret, out };
}

function nextRow(name, rows) {
  const i = state.cursors[name] ?? 0;
  state.cursors[name] = i + 1;
  return rows[i];
}

function handle(req) {
  const { id, method } = req;
  const a = req.args || [];
  const v = (n) => a[n]?.in;
  switch (method) {
    case "Connect_Net":
      if (v(0) === "unreachable") return { id, ok: false, error: { code: "COM_ERROR", message: "Connection failed", hresult: "0x80004005" } };
      return reply(id, a, true);
    case "Disconnect": return reply(id, a, null);
    case "Echo": return reply(id, a, true);
    case "GetSerialNumber": return reply(id, a, true, ["FAKE123"]);
    case "GetProductCode": return reply(id, a, true, ["x 2008"]);
    case "GetFirmwareVersion": return reply(id, a, true, ["Ver 6.60 Apr 18 2025"]);
    case "GetPlatform": return reply(id, a, true, ["ZLM60_TFT"]);
    case "GetDeviceMAC": return reply(id, a, true, ["00:17:61:12:0a:af"]);
    case "GetSDKVersion": return reply(id, a, true, ["6.3.1.55"]);
    case "GetDeviceStatus": {
      const val = { ...state.status, 2: state.users.length, 6: state.punches.length }[v(1)];
      return val === undefined ? reply(id, a, false) : reply(id, a, true, [val]);
    }
    case "GetDeviceTime": return reply(id, a, true, [2026, 11, 30, 20, 43, 21]);
    case "SetDeviceTime2": case "EnableDevice": case "RestartDevice": case "ClearGLog": case "SetStrCardNumber": return reply(id, a, true);
    case "ReadGeneralLogData":
      state.cursors.att = 0;
      // empty table (or a forced rejection) -> false, exactly as the real device behaves
      return rejectReads || state.punches.length === 0 ? reply(id, a, false) : reply(id, a, true);
    case "SSR_GetGeneralLogData": { const r = nextRow("att", state.punches); return r ? reply(id, a, true, r) : reply(id, a, false); }
    case "ReadSuperLogData": state.cursors.op = 0; return reply(id, a, true);
    case "GetSuperLogData": { const r = nextRow("op", state.opLogs); return r ? reply(id, a, true, r) : reply(id, a, false); }
    case "ReadAllUserID":
      state.cursors.usr = 0;
      state.cache = state.users.map((u) => ({ ...u }));
      return rejectReads || state.users.length === 0 ? reply(id, a, false) : reply(id, a, true);
    case "SSR_GetAllUserInfo": {
      const u = nextRow("usr", state.users);
      if (u) state.current = u;
      return u ? reply(id, a, true, [u.id, u.name, u.password, u.privilege, u.enabled]) : reply(id, a, false);
    }
    case "GetStrCardNumber": return reply(id, a, true, [state.current?.card ?? "0"]);
    case "SSR_GetUserInfo": {
      const u = state.cache.find((x) => x.id === v(1));
      return u ? reply(id, a, true, [u.name, u.password, u.privilege, u.enabled]) : reply(id, a, false);
    }
    case "SSR_SetUserInfo": {
      const rec = { id: v(1), name: v(2), password: v(3), privilege: v(4), enabled: v(5), card: "0" };
      const i = state.users.findIndex((x) => x.id === rec.id);
      if (i >= 0) state.users[i] = { ...state.users[i], ...rec }; else state.users.push(rec);
      state.cache = state.cache.filter((x) => x.id !== rec.id).concat([{ ...rec }]);
      return reply(id, a, true);
    }
    case "SSR_DeleteEnrollDataExt": state.users = state.users.filter((x) => x.id !== v(1)); return reply(id, a, true);
    case "GetUserTmpExStr": return v(1) === "1" && v(2) === 0 ? reply(id, a, true, [1, "VEVNUExBVEU=", 12]) : reply(id, a, false);
    case "SetUserTmpExStr": return reply(id, a, true);
    case "GetDoors": return reply(id, a, true, [""]);
    case "SetDoors": return reply(id, a, true);
    case "GetDoorsStatus": return reply(id, a, true, [1]);
    case "GetBells": return reply(id, a, true, [""]);
    case "SetBells": return reply(id, a, true);
    case "GetHolidays": return reply(id, a, true, [""]);
    case "SetHolidays": return reply(id, a, true);
    case "GetSysOption": return reply(id, a, true, ["", ""]);
    case "SetSysOption": return reply(id, a, true);
    case "ClearData": return reply(id, a, true);
    case "UpdateFirmware": return reply(id, a, true);
    case "DelUserTmp": return reply(id, a, true);
    case "GetSMS": return reply(id, a, true, ["", ""]);
    case "SetSMS": return reply(id, a, true);
    case "DeleteSMS": return reply(id, a, true);
    case "PowerOffDevice": return reply(id, a, true);
    case "DeleteAttlogBetweenTheDate": return reply(id, a, true);
        default: return { id, ok: false, error: { code: "UNKNOWN_METHOD", message: String(method) } };
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
console.log(JSON.stringify({ event: "ready", pid: process.pid }));

let chain = Promise.resolve();
rl.on("line", (line) => {
  chain = chain.then(async () => {
    let req;
    try { req = JSON.parse(line); } catch { console.log(JSON.stringify({ id: "", ok: false, error: { code: "BAD_REQUEST", message: "invalid JSON" } })); return; }
    if (calls++ >= crashAfter) process.exit(1);
    if (delayMs && (!slowMethod || slowMethod === req.method)) await new Promise((r) => setTimeout(r, delayMs));
    if (logFile) fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), pid: process.pid, op: req.op, method: req.method, args: req.args }) + "\n");
    let res;
    if (req.op === "ping") res = { id: req.id, ok: true, ret: true, out: [] };
    else if (req.op === "shutdown") { console.log(JSON.stringify({ id: req.id, ok: true, ret: true, out: [] })); process.exit(0); }
    else if (req.op === "call") res = handle(req);
    else res = { id: req.id, ok: false, error: { code: "BAD_REQUEST", message: "unknown op" } };
    console.log(JSON.stringify(res));
  });
});
