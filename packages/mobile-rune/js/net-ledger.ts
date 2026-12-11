/// <reference path="./natives.d.ts" />
// STELLA_NET_LEDGER=1 (dev measurement): every byte the JS sends and receives over fetch and sockets,
// summed per source (host + path, and per frame kind on sockets), written to
// Documents/net-ledger.json every 10 s. Bytes are what JS sees (bodies after HTTP decompression,
// socket frames whole); headers are counted as their text.

type Row = { down: number; up: number; n: number };

export function installNetLedger() {
  const g = globalThis as any;
  const N = __native as any;
  const t0 = N.now();
  const rows = new Map<string, Row>();
  const minutes: Array<Record<string, number>> = [];
  const add = (key: string, down: number, up: number) => {
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { down: 0, up: 0, n: 0 }));
    r.down += down; r.up += up; r.n += 1;
    const m = Math.floor((N.now() - t0) / 60000);
    const bucket = (minutes[m] ??= {});
    const top = key.split(" ").slice(0, 3).join(" ");
    bucket[top] = (bucket[top] ?? 0) + down + up;
  };
  const norm = (u: string) => {
    try {
      const url = new URL(u);
      return `${url.host}${url.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{12,}|[A-Za-z0-9_-]{22,}|\d{3,}/g, "…")}`;
    } catch { return u.slice(0, 60); }
  };
  const size = (b: unknown): number => typeof b === "string" ? b.length : b && typeof (b as any).byteLength === "number" ? (b as any).byteLength : 0;

  // fetch
  const fetchKeys = new Map<number, string>();
  const nFetch = N.fetch.bind(N);
  N.fetch = (id: number, req: any, body: any) => {
    let key = `fetch ${req.method ?? "GET"} ${norm(req.url)}`;
    fetchKeys.set(id, key);
    const headerBytes = Object.entries(req.headers ?? {}).reduce((s, [k, v]) => s + k.length + String(v).length + 4, 0);
    add(key, 0, size(body) + headerBytes + req.url.length + 16);
    return nFetch(id, req, body);
  };
  const fetchEvent0 = g.__fetchEvent;
  g.__fetchEvent = (id: number, kind: string, a?: any, b?: any, c?: any) => {
    const key = fetchKeys.get(id);
    if (key) {
      if (kind === "head") add(key, Object.entries(b ?? {}).reduce((s, [k, v]) => s + k.length + String(v).length + 4, 0) + 16, 0);
      else if (kind === "data") add(key, size(a), 0);
      else if (kind === "end" || kind === "error") fetchKeys.delete(id);
    }
    return fetchEvent0(id, kind, a, b, c);
  };

  // sockets
  const sockKeys = new Map<number, string>();
  const views = new Map<string, string>(); // `${socket}:${subId}` → view
  // What changed between a live view's whole values (`value` frames re-sent for one subscription): the paths that
  // differ, so a view that keeps re-sending shows why (a clock field, one counter, or the same value again).
  const lastValues = new Map<string, unknown>();
  const changes: Array<{ s: number; view: string; bytes: number; paths: string[] }> = [];
  const diffPaths = (a: unknown, b: unknown, path: string, out: string[]) => {
    if (out.length >= 8) return;
    if (a === b) return;
    if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
      for (const k of new Set([...Object.keys(a as object), ...Object.keys(b as object)])) diffPaths((a as any)[k], (b as any)[k], path ? `${path}.${k}` : k, out);
      return;
    }
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${path}: ${JSON.stringify(a)?.slice(0, 40)} → ${JSON.stringify(b)?.slice(0, 40)}`);
  };
  const nOpen = N.wsOpen.bind(N);
  N.wsOpen = (id: number, url: string, protocols: string[]) => {
    const key = `ws ${norm(url)}`;
    sockKeys.set(id, key);
    add(`${key} open`, 300, 400 + url.length);
    return nOpen(id, url, protocols);
  };
  const classify = (id: number, d: string, out: boolean): string => {
    if (d === "ping" || d === "pong") return d;
    let f: any;
    try { f = JSON.parse(d); } catch { return `text:${d.slice(0, 10)}`; }
    if (!f || typeof f !== "object") return "json";
    if (typeof f.t === "string") {
      if (out && f.t === "sub" && f.id) views.set(`${id}:${f.id}`, String(f.view));
      const view = f.view ?? (f.id !== undefined ? views.get(`${id}:${f.id}`) : undefined);
      if (!out && f.t === "value" && view && f.id !== undefined && changes.length < 400) {
        const key = `${id}:${f.id}`;
        const value = f.value ?? f.v;
        const paths: string[] = [];
        if (lastValues.has(key)) diffPaths(lastValues.get(key), value, "", paths);
        else paths.push("(first)");
        lastValues.set(key, value);
        changes.push({ s: Math.round((N.now() - t0) / 1000), view, bytes: d.length, paths: paths.length ? paths : ["(same value)"] });
      }
      return `${f.t}${view ? ` ${view}` : ""}`;
    }
    const type = f.type ?? f.kind ?? f.op ?? "?";
    if (type === "record") return `record ${f.kind}${f.kind === "message" ? ` ${f.role}${f.hidden ? " hidden" : ""}` : f.kind === "turn" ? ` ${f.phase}` : f.kind === "card" ? ` ${f.card?.type}` : ""}`;
    if (type === "backfill") return `backfill`;
    return String(type);
  };
  const nSend = N.wsSend.bind(N);
  N.wsSend = (id: number, data: any) => {
    const key = sockKeys.get(id) ?? "ws ?";
    add(`${key} > ${typeof data === "string" ? classify(id, data, true) : "binary"}`, 0, size(data) + 6);
    return nSend(id, data);
  };
  const wsEvent0 = g.__wsEvent;
  g.__wsEvent = (id: number, kind: string, a?: any, b?: any) => {
    if (kind === "message") {
      const key = sockKeys.get(id) ?? "ws ?";
      add(`${key} < ${typeof a === "string" ? classify(id, a, false) : "binary"}`, size(a) + 4, 0);
    } else if (kind === "close" || kind === "error") sockKeys.delete(id);
    return wsEvent0(id, kind, a, b);
  };

  const write = () => {
    const sorted = [...rows.entries()].sort((x, y) => (y[1].down + y[1].up) - (x[1].down + x[1].up));
    let down = 0, up = 0;
    for (const [, r] of sorted) { down += r.down; up += r.up; }
    const out = { elapsedS: Math.round((N.now() - t0) / 1000), down, up, rows: Object.fromEntries(sorted), minutes, valueChanges: changes };
    N.writeFile(`${N.env.documents}/net-ledger.json`, JSON.stringify(out, null, 1));
  };
  setInterval(write, 10_000);
  g.__netLedger = { write, rows, reset: () => { rows.clear(); minutes.length = 0; } };
}