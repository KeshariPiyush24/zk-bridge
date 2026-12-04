// Prints docs/ROUTES.md from the route table: `npm run docs:routes`
import { routes } from "../routes/resources.js";

const lines = [
  "# Routes",
  "",
  "Generated from `server/src/routes/resources.ts` by `npm run docs:routes`. Do not edit by hand.",
  "All paths are under `/v1`. Scope = minimum API-key scope. Destructive routes also need `ZKB_ALLOW_DESTRUCTIVE=true` and header `X-Confirm: <deviceId>`.",
  "",
  "| Method | Path | Scope | Destructive | Notes |",
  "|---|---|---|---|---|",
];
for (const r of routes) {
  lines.push(`| ${r.method} | \`${r.path.replace(/:(\w+)/g, "{$1}")}\` | ${r.scope} | ${r.destructive ? "yes" : ""} | ${r.summary}${r.experimental ? " **(experimental)**" : ""} |`);
}
lines.push("", "Also: `GET /healthz`, `GET /readyz`, `GET /openapi.json`, `GET /v1/devices`, `GET /v1/devices/{id}`, `GET /v1/push/status` (see PUSH.md), `GET /v1/sync/status` (see SYNC.md, read scope), and the admin escape hatch `POST /v1/devices/{id}/sdk/{method}`.");
console.log(lines.join("\n"));
