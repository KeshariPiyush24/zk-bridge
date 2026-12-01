#!/usr/bin/env node
// Mock CoreOne server for testing ZK Bridge sync engine locally.
// Implements all five endpoints with REAL HMAC verification and in-memory state.
// Usage: ZKB_SECRET=... node scripts/dev-coreone.mjs [port=9091]
import http from "http";
import crypto from "crypto";

const secret = process.env.ZKB_SECRET;
if (!secret) { console.error("set ZKB_SECRET"); process.exit(1); }
const port = Number(process.argv[2] ?? 9091);

// In-memory state
const state = {
  desiredUsers: [], // array of { enrollNumber, name, privilege, enabled, state: "present"|"disabled", cardNumber? }
  commands: [], // array of { id, serial, jobType, params }
  nextCommandId: 1,
  attendance: [], // array of received attendance records
  syncReports: [], // array of received sync reports
  heartbeats: [], // array of received heartbeats
  revisions: {}, // per-serial revision string (opaque)
};

function verifyRequest(req, body) {
  const ts = String(req.headers["x-zkb-timestamp"] ?? "");
  const want = `sha256=${crypto.createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;
  const got = String(req.headers["x-zkb-signature"] ?? "");
  
  const sigOk = got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  const fresh = Math.abs(Date.now() / 1000 - Number(ts)) <= 300;
  
  return { sigOk, fresh };
}

function logRequest(method, path, serial, details = "") {
  const time = new Date().toISOString();
  console.log(`[${time}] ${method} ${path}${serial ? ` serial=${serial}` : ""}${details ? ` ${details}` : ""}`);
}

http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const { sigOk, fresh } = verifyRequest(req, raw);
    
    // Check auth on all endpoints except _control
    if (!req.url?.startsWith("/_control")) {
      if (!sigOk || !fresh) {
        logRequest(req.method, req.url, "", `auth=FAIL sig=${sigOk} fresh=${fresh}`);
        res.statusCode = 401;
        return res.end("bad signature or stale timestamp");
      }
    }

    try {
      // Control endpoints (no auth)
      if (req.url === "/_control/state" && req.method === "GET") {
        logRequest("GET", "/_control/state", "");
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify(state, null, 2));
      }

      if (req.url === "/_control/users" && req.method === "POST") {
        const body = JSON.parse(raw || "{}");
        state.desiredUsers = body.users || [];
        logRequest("POST", "/_control/users", "", `count=${state.desiredUsers.length}`);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ ok: true }));
      }

      if (req.url === "/_control/commands" && req.method === "POST") {
        const body = JSON.parse(raw || "{}");
        const cmd = {
          id: String(state.nextCommandId++),
          serial: body.serial,
          jobType: body.jobType,
          params: body.params || {},
        };
        state.commands.push(cmd);
        logRequest("POST", "/_control/commands", body.serial, `jobType=${body.jobType}`);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ id: cmd.id }));
      }

      // Bridge endpoints
      if (req.url === "/hardware/v1/bridge/attendance" && req.method === "POST") {
        const body = JSON.parse(raw);
        state.attendance.push({ timestamp: new Date().toISOString(), data: body });
        logRequest("POST", "/hardware/v1/bridge/attendance", body.deviceSerial, `records=${body.records?.length || 0}`);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ accepted: body.records?.length || 0 }));
      }

      if (req.url === "/hardware/v1/bridge/sync" && req.method === "POST") {
        const body = JSON.parse(raw);
        const serial = body.device?.serial;
        const knownRev = body.knownRevision;
        const changes = body.changes || [];
        const users = body.users || [];

        // Store the sync report
        state.syncReports.push({
          timestamp: new Date().toISOString(),
          serial,
          knownRevision: knownRev,
          users,
          changes,
        });

        // Track revision as opaque string
        const currentRev = state.revisions[serial] ?? null;
        const nextRev = currentRev ? `${currentRev}-next` : "2024-12-01T15:27:58Z"; // Generate next revision

        // If knownRevision matches current revision (string comparison) and no desired changes, return unchanged
        if (knownRev === currentRev && state.desiredUsers.length === 0) {
          logRequest("POST", "/hardware/v1/bridge/sync", serial, `rev=${nextRev} unchanged=true changes=${changes.length}`);
          res.setHeader("content-type", "application/json");
          return res.end(JSON.stringify({
            unchanged: true,
            revision: nextRev,
            unclaimed: [],
          }));
        }

        // Update revision and return desired users
        state.revisions[serial] = nextRev;
        const responseBody = {
          revision: nextRev,
          desired: state.desiredUsers,
          unclaimed: [],
        };

        logRequest("POST", "/hardware/v1/bridge/sync", serial, `rev=${nextRev} desired=${state.desiredUsers.length} changes=${changes.length}`);
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify(responseBody));
      }

      if (req.url?.startsWith("/hardware/v1/bridge/commands?")) {
        const url = new URL(`http://localhost${req.url}`);
        const serial = url.searchParams.get("serial");
        const limit = Number(url.searchParams.get("limit") ?? 10);

        // Get commands for this serial, pop from queue
        const cmds = state.commands.splice(0, limit).filter(c => c.serial === serial);
        logRequest("GET", `/hardware/v1/bridge/commands?serial=${serial}&limit=${limit}`, serial, `commands=${cmds.length}`);
        
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ commands: cmds }));
      }

      if (req.url?.startsWith("/hardware/v1/bridge/commands/")) {
        const match = req.url.match(/\/commands\/([^/]+)\/result$/);
        if (match && req.method === "POST") {
          const cmdId = match[1];
          const body = JSON.parse(raw);
          logRequest("POST", `/hardware/v1/bridge/commands/${cmdId}/result`, "", `status=${body.status}`);
          res.setHeader("content-type", "application/json");
          return res.end(JSON.stringify({ ok: true }));
        }
      }

      if (req.url === "/hardware/v1/bridge/heartbeat" && req.method === "POST") {
        const body = JSON.parse(raw);
        state.heartbeats.push({ timestamp: new Date().toISOString(), data: body });
        logRequest("POST", "/hardware/v1/bridge/heartbeat", body.device?.serial, "");
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ ok: true }));
      }

      // Not found
      res.statusCode = 404;
      res.end("not found");
    } catch (err) {
      console.error("Error:", err.message);
      res.statusCode = 500;
      res.end("internal error");
    }
  });
}).listen(port, () => console.log(`dev-coreone on :${port} (secret=${secret.slice(0, 8)}...)`));
