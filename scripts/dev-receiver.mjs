#!/usr/bin/env node
// Reference receiver for ZK Bridge pushes. Verifies the HMAC signature and prints every batch.
// Usage: ZKB_PUSH_SECRET=... node scripts/dev-receiver.mjs [port=9090]
// It is also the executable spec of docs/PUSH.md: a real receiver must do the same checks.
import http from "http";
import crypto from "crypto";

const secret = process.env.ZKB_PUSH_SECRET;
if (!secret) { console.error("set ZKB_PUSH_SECRET"); process.exit(1); }
const port = Number(process.argv[2] ?? 9090);
const seen = new Set();

http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8"); // sign/verify the exact bytes, never re-serialised JSON
    const ts = String(req.headers["x-zkb-timestamp"] ?? "");
    const want = `sha256=${crypto.createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex")}`;
    const got = String(req.headers["x-zkb-signature"] ?? "");
    const ok = got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
    const fresh = Math.abs(Date.now() / 1000 - Number(ts)) <= 300;
    if (!ok || !fresh) {
      console.log(`REJECT signature=${ok} fresh=${fresh}`);
      res.statusCode = 401;
      return res.end("bad signature or stale timestamp");
    }
    const b = JSON.parse(raw);
    let isNew = 0;
    for (const r of b.records) if (!seen.has(r.eventId)) { seen.add(r.eventId); isNew++; }
    console.log(`OK device=${b.deviceId} serial=${b.deviceSerial} records=${b.records.length} new=${isNew}`);
    for (const r of b.records) console.log(`   ${r.timestamp}  user=${r.enrollNumber} verify=${r.verifyMode} inout=${r.inOutMode}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ accepted: isNew, duplicates: b.records.length - isNew }));
  });
}).listen(port, () => console.log(`dev receiver on :${port}`));
