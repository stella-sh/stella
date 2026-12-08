// Dev measurements (STELLA_TRACE=1): milestones for the app's marks file (`__stellaTrace.mark`)
// and, while a perf recording runs (the app calls `__stellaTraceCtl`), every JS task's run time
// by entry point plus the bridge's render/op/byte counts, written to Documents/jstrace-<label>.json;
// the "launch" recording runs from boot to the chat on screen.
import { stats } from "../../desktop-rune/host/bridge";
import { traceRoute } from "../../desktop-rune/host/services/trace";

/** With STELLA_RUNE_TRACE=1 too: React's work in the recording, as time by kind of task (`react.sync` is the work
 *  done in microtasks, which the entry points' run times above leave out), the components rendered and the ones
 *  that started a render themselves. */
const react = (reset: boolean) => {
  const t = traceRoute(new URLSearchParams(reset ? "reset=1" : "")) as { enabled: boolean; rows?: [string, string, number, number][]; renders?: unknown; triggers?: unknown; selfMs?: unknown; renderCount?: number; updateCalls?: number; updateChanged?: number };
  if (!t.enabled) return undefined;
  const ms: Record<string, number> = {};
  const n: Record<string, number> = {};
  for (const [kind, name, , dur] of t.rows ?? []) {
    const k = kind === "task" || kind === "commit" ? name : kind;
    ms[k] = (ms[k] ?? 0) + dur;
    n[k] = (n[k] ?? 0) + 1;
  }
  return { ms, n, renderCount: t.renderCount, renders: t.renders, triggers: t.triggers, selfMs: t.selfMs, updateCalls: t.updateCalls, updateChanged: t.updateChanged };
};

const ENTRIES = ["__runeEvent", "__timerFire", "__fetchEvent", "__wsEvent"] as const;

export function installTrace() {
  const g = globalThis as any;
  const launchUntilMs = Math.max(0, Number(__native.env.env.STELLA_TRACE_UNTIL_MS ?? 0) || 0);
  let rec: { label: string; t0: number; tasks: [string, number, number][]; busy: Record<string, number>; count: Record<string, number>; stats: typeof stats } | null = null;
  for (const name of ENTRIES) {
    const fn = g[name];
    if (typeof fn !== "function") continue;
    const short = name.slice(2);
    g[name] = function (this: unknown, ...args: unknown[]) {
      if (!rec) return fn.apply(this, args);
      const t0 = __native.now();
      try {
        return fn.apply(this, args);
      } finally {
        const r = rec;
        if (r) {
          const dt = __native.now() - t0;
          r.busy[short] = (r.busy[short] ?? 0) + dt;
          r.count[short] = (r.count[short] ?? 0) + 1;
          if (dt >= 2) r.tasks.push([short, t0 - __native.env.processStartMs, dt]);
        }
      }
    };
  }
  g.__stellaTrace = {
    mark: (name: string) => {
      __native.post(JSON.stringify({ cmd: "trace.mark", name }));
      if (name === "chat.ready" && rec?.label === "launch" && !launchUntilMs) g.__stellaTraceCtl("launch", false);
    },
  };
  g.__stellaTraceCtl = (label: string, on: boolean) => {
    if (on) {
      react(true);
      rec = { label, t0: __native.now(), tasks: [], busy: {}, count: {}, stats: { ...stats } };
      return;
    }
    const r = rec;
    if (!r || r.label !== label) return;
    rec = null;
    const delta = Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, v - (r.stats as any)[k]]));
    const out = { label, durMs: __native.now() - r.t0, busy: r.busy, count: r.count, bridge: delta, react: react(true), tasks: r.tasks };
    __native.writeFile(`${__native.env.documents}/jstrace-${label}.json`, JSON.stringify(out));
  };
  // STELLA_TRACE_UNTIL_MS=<ms>: the recording runs that long as "catchup" (jstrace-catchup.json) instead
  // of ending at chat.ready, so a launch that shows the cached chat and then catches up is recorded through it.
  g.__stellaTraceCtl(launchUntilMs ? "catchup" : "launch", true);
  if (launchUntilMs) setTimeout(() => g.__stellaTraceCtl("catchup", false), launchUntilMs);
  traceNetwork(g.__stellaTrace.mark);
}

/** STELLA_TRACE=1: every fetch and socket of the run as marks (`net.*`), so a launch or a return
 *  to the app shows what it waited on and how much it pulled. */
function traceNetwork(mark: (name: string) => void) {
  const g = globalThis as any;
  const short = (u: string) => {
    try {
      const url = new URL(u);
      const q = [...url.searchParams.keys()].filter((k) => k !== "protocol").map((k) => `${k}=${(url.searchParams.get(k) ?? "").slice(0, 24)}`).join("&");
      return `${url.host}${url.pathname.replace(/[0-9a-f]{8,}|[A-Za-z0-9_-]{20,}/g, "…")}${q ? `?${q}` : ""}`;
    } catch {
      return u.slice(0, 80);
    }
  };
  let n = 0;
  // STELLA_NET_DELAY_MS=<ms>: each request and each socket frame waits that long first, a phone
  // network's round trip on the simulator's fast one.
  const delay = Math.max(0, Number(__native.env.env.STELLA_NET_DELAY_MS ?? 0) || 0);
  const wait = () => (delay ? new Promise<void>((resolve) => setTimeout(resolve, delay)) : Promise.resolve());
  const fetch0 = g.fetch;
  g.fetch = async (input: any, init: any = {}) => {
    const id = ++n;
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    let what = "";
    if (typeof init?.body === "string" && init.body.length < 4000) {
      const m = /"(?:path|name|method|op|type)"\s*:\s*"([^"]{1,60})"/.exec(init.body);
      if (m) what = ` ${m[1]}`;
    }
    mark(`net.fetch>${id} ${init?.method ?? input?.method ?? "GET"} ${short(url)}${what}`);
    try {
      await wait();
      const res = await fetch0(input, init);
      mark(`net.fetch<${id} ${res.status} ${res.headers?.get?.("content-length") ?? "?"}B`);
      return res;
    } catch (e) {
      mark(`net.fetch!${id} ${e instanceof Error ? e.message.slice(0, 60) : ""}`);
      throw e;
    }
  };
  // Every socket, also those whose constructor a module took before this ran (the backend client's):
  // the prototype the polyfill's sockets share.
  const proto = (g.__wsPolyfill ?? g.WebSocket).prototype;
  const ids = new WeakMap<object, number>();
  // STELLA_NET_SUSPEND_DROP=1: hiding the app kills every socket open then without a word, as iOS
  // does to a suspended app's connections: nothing more arrives on them and what is sent is lost.
  const open = new Set<any>();
  const dead = new WeakSet<object>();
  if (__native.env.env.STELLA_NET_SUSPEND_DROP === "1") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "hidden") return;
      for (const ws of open) dead.add(ws);
      if (open.size) mark(`net.ws.suspend-drop ${open.size}`);
      open.clear();
    });
  }
  // A history page's request and answer (`g`: a gap or resume, `o`: older), ready's window and a reset's reason.
  const range = (d: string): string => {
    const head = d.slice(0, 400);
    const num = (key: string) => new RegExp(`"${key}"\\s*:\\s*(-?\\d+)`).exec(head)?.[1];
    const req = /"requestId"\s*:\s*"([^"]{1,16})"/.exec(head)?.[1];
    const reason = /"reason"\s*:\s*"([^"]{1,16})"/.exec(head)?.[1];
    const from = num("fromSeq") ?? num("windowStartSeq");
    const to = num("toSeq") ?? num("headSeq");
    return `${req ? ` ${req}` : ""}${from !== undefined || to !== undefined ? ` ${from ?? "?"}-${to ?? "?"}` : ""}${reason ? ` ${reason}` : ""}`;
  };
  const idOf = (ws: any) => {
    let id = ids.get(ws);
    if (id === undefined) {
      id = ++n;
      ids.set(ws, id);
      mark(`net.ws>${id} ${short(String(ws.url ?? ws._url ?? ""))}`);
    }
    return id;
  };
  const dispatch0 = proto.dispatchEvent;
  proto.dispatchEvent = function (this: any, event: any): boolean {
    if (dead.has(this)) return true;
    const id = idOf(this);
    const type = event?.type;
    if (type === "open") open.add(this);
    else if (type === "close") open.delete(this);
    if (type === "open") mark(`net.ws.open ${id}`);
    else if (type === "close") mark(`net.ws.close ${id} ${event?.code ?? ""}`);
    else if (type === "message") {
      const d = typeof event?.data === "string" ? event.data : "";
      const kind = /"(?:type|kind|op)"\s*:\s*"([^"]{1,30})"/.exec(d.slice(0, 200))?.[1] ?? d.slice(0, 12);
      const view = /"(?:view|name)"\s*:\s*"([^"]{1,40})"/.exec(d.slice(0, 300))?.[1];
      const recs = (d.match(/"seq"\s*:/g) ?? []).length;
      mark(`net.ws<${id} ${kind}${view ? ` ${view}` : ""}${kind === "backfill" || kind === "ready" || kind === "reset" ? range(d) : ""} ${d.length}B${recs ? ` seq×${recs}` : ""}`);
    }
    if (!delay || type !== "message" && type !== "open") return dispatch0.call(this, event);
    setTimeout(() => dispatch0.call(this, event), delay);
    return true;
  };
  const send0 = proto.send;
  proto.send = function (this: any, data: unknown) {
    if (dead.has(this)) return;
    const id = idOf(this);
    const d = typeof data === "string" ? data : "";
    if (d !== "ping") {
      const kind = /"(?:type|kind|op)"\s*:\s*"([^"]{1,30})"/.exec(d.slice(0, 200))?.[1] ?? d.slice(0, 12);
      const view = /"(?:view|name)"\s*:\s*"([^"]{1,40})"/.exec(d.slice(0, 300))?.[1];
      mark(`net.ws>${id} send ${kind}${view ? ` ${view}` : ""}${kind === "backfill" ? range(d) : ""} ${d.length}B`);
    }
    return send0.call(this, data);
  };
}