// Device timezone helpers. The device reports wall-clock time with no zone; the registry gives the IANA zone.
// shortcut: wall-clock times inside a DST "fall back" hour are ambiguous; we pick the first occurrence. Upgrade if a site observes DST.
export interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function instantToWall(ms: number, tz: string): Wall {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(new Date(ms))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return { y: p.year!, mo: p.month!, d: p.day!, h: p.hour!, mi: p.minute!, s: p.second! };
}

/** UTC offset of `tz` at an instant, in minutes. */
export function tzOffsetMinutes(ms: number, tz: string): number {
  const w = instantToWall(ms, tz);
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

export function wallToInstant(w: Wall, tz: string): number {
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  const off1 = tzOffsetMinutes(asUtc, tz);
  const guess = asUtc - off1 * 60000;
  const off2 = tzOffsetMinutes(guess, tz);
  return off2 === off1 ? guess : asUtc - off2 * 60000;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function wallToIso(w: Wall, tz: string): string {
  const off = tzOffsetMinutes(wallToInstant(w, tz), tz);
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return `${pad(w.y, 4)}-${pad(w.mo)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
