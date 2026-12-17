/// <reference path="./natives.d.ts" />
// Dev-only (STELLA_REPLAY=1): the chat socket is answered from a file instead of the backend, so
// a real conversation's records can be played back into the app at the pace they arrived (or
// faster) without signing in to its account or writing anything anywhere. Everything else (sign-in,
// views, Drive) still talks to the backend the build points at.
//
// Documents/replay.json: { epoch, title, records: JournalRecord[] (ascending seq), live?: LiveTurnSnapshot }.
// Launch environment:
//   STELLA_REPLAY_START   how many of the records have "already happened" when the app opens (default: half)
//   STELLA_REPLAY_SPEED   time compression for the rest (default 20)
//   STELLA_REPLAY_MAX_GAP longest pause between two records, ms after compression (default 1500)
//   STELLA_REPLAY_AGENTS  running background agents the chat reports (default 4), also as the
//                         backend's agent ledger (`agentThreads.running` / `.forConversation`), so
//                         the activity menu lists them, titled like the recording's own agents
//   STELLA_REPLAY_BACKFILL_MS how long a request for older records takes to answer (default 60)
//   STELLA_REPLAY_WINDOW  how many of the newest records a fresh open gets (default 100, the hub's)
// `globalThis.__stellaReplay` = { pause(), resume(), burst(n), state(), events() } for the debug driver.

type Rec = { seq: number; kind: string; createdAtMs?: number; turnId?: string; role?: string; payload?: any };
type File = { epoch: number; title: string; records: Rec[]; live?: import("@stella/contracts/conversation-protocol").LiveTurnSnapshot };

const INITIAL_WINDOW = 100;
const BACKFILL_CHUNK = 200;

export function installReplay() {
  const g = globalThis as any;
  const env = __native.env.env as Record<string, string | undefined>;
  const text = __native.readText(`${__native.env.documents}/replay.json`);
  if (!text) {
    console.warn("[replay] no Documents/replay.json; the chat socket stays real");
    return;
  }
  const file = JSON.parse(text) as File;
  const records = file.records;
  const num = (v: string | undefined, d: number) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);
  const speed = Math.max(0.1, num(env.STELLA_REPLAY_SPEED, 20));
  const maxGap = num(env.STELLA_REPLAY_MAX_GAP, 1500);
  const agentCount = num(env.STELLA_REPLAY_AGENTS, 4);
  const backfillMs = Math.max(0, num(env.STELLA_REPLAY_BACKFILL_MS, 60));
  const initialWindow = Math.max(1, num(env.STELLA_REPLAY_WINDOW, INITIAL_WINDOW));
  // What the socket was asked and answered, with times, for measuring how the chat pages
  // (`__stellaReplay.events()`).
  const events: object[] = [];
  let next = Math.max(1, Math.min(records.length, Math.round(num(env.STELLA_REPLAY_START, records.length / 2))));
  let paused = env.STELLA_REPLAY_PAUSED === "1";
  let sent = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const live = new Set<ReplaySocket>();
  const Real = g.WebSocket;
  const head = () => records[next - 1]!.seq;
  const floor = records[0]!.seq;
  const bySeq = (from: number, to: number) => records.filter((r) => r.seq >= from && r.seq <= to && r.seq <= head());

  const titles = agentTitles(records);
  const agentsStartedAt = Date.now();
  const agents = () =>
    Array.from({ length: agentCount }, (_, i) => ({
      agentId: `replay-agent-${i + 1}`,
      title: titles[i % titles.length]!,
      status: "running",
      createdAtMs: agentsStartedAt - (agentCount - i) * 60_000,
      updatedAtMs: Date.now(),
    }));

  const broadcast = (frame: object) => {
    const data = JSON.stringify(frame);
    for (const s of live) s._deliver(data);
  };

  /** The live tool frames a turn's tool results had before they were journaled. */
  const toolFramesFor = (r: Rec): object[] => {
    if (r.kind !== "message" || r.role !== "toolResult" || !r.turnId) return [];
    const p = r.payload ?? {};
    if (typeof p.toolCallId !== "string" || typeof p.toolName !== "string") return [];
    return [
      { type: "tool", turnId: r.turnId, toolCallId: p.toolCallId, name: p.toolName, phase: "start" },
      { type: "tool", turnId: r.turnId, toolCallId: p.toolCallId, name: p.toolName, phase: "end", isError: !!p.isError },
    ];
  };

  const step = () => {
    timer = null;
    if (paused || next >= records.length) return;
    // Records made in the same instant go out together, as the hub broadcasts a turn's last ones.
    const at = records[next]!.createdAtMs ?? 0;
    do {
      const r = records[next]!;
      for (const f of toolFramesFor(r)) broadcast(f);
      next += 1;
      sent += 1;
      broadcast({ type: "record", ...r });
    } while (next < records.length && (records[next]!.createdAtMs ?? 0) - at < 5);
    schedule();
  };

  const schedule = () => {
    if (timer || paused || next >= records.length || live.size === 0) return;
    const gap = ((records[next]!.createdAtMs ?? 0) - (records[next - 1]!.createdAtMs ?? 0)) / speed;
    timer = setTimeout(step, Math.max(0, Math.min(maxGap, gap)));
  };

  class ReplaySocket {
    static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
    readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
    readyState = 0;
    protocol = "stella.v1";
    extensions = "";
    bufferedAmount = 0;
    binaryType = "blob";
    onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
    constructor(readonly url: string) {
      setTimeout(() => this.open(), 40);
    }
    private open() {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      live.add(this);
      this.onopen?.({ type: "open" });
      const u = new URL(this.url);
      const since = Number(u.searchParams.get("since") ?? -1);
      const epoch = u.searchParams.get("epoch");
      const sameEpoch = epoch === null || Number(epoch) === file.epoch;
      const resume = sameEpoch && since >= floor - 1 && head() - since <= 300;
      const from = resume ? since + 1 : Math.max(floor, head() - initialWindow + 1);
      const opening = bySeq(from, head());
      const id = decodeURIComponent(u.pathname.split("/")[2] ?? "");
      this._deliver(JSON.stringify({
        type: "ready",
        protocol: Number(u.searchParams.get("protocol") ?? 1),
        conversationId: id,
        epoch: file.epoch,
        headSeq: head(),
        windowStartSeq: opening[0]?.seq ?? head() + 1,
        floorSeq: floor,
        title: file.title,
        activity: "idle",
        authExpiresAtMs: Date.now() + 3_600_000,
        serverTimeMs: Date.now(),
        // The journal alone doesn't recreate a running tool. Use the recorded live snapshot
        // only at the head it describes, not while replaying an earlier window.
        live: next === records.length ? file.live ?? null : null,
        agents: agents(),
      }));
      for (const r of opening) this._deliver(JSON.stringify({ type: "record", ...r }));
      events.push({ t: Date.now(), ev: "open", n: opening.length });
      console.info(`[replay] socket open: since=${since} head=${head()} opening=${opening.length} left=${records.length - next} speed=${speed}`);
      schedule();
    }
    /** @internal */ _deliver(data: string) {
      if (this.readyState === 1) this.onmessage?.({ type: "message", data });
    }
    send(data: unknown) {
      if (this.readyState !== 1) throw new Error("WebSocket is not open");
      if (data === "ping") {
        setTimeout(() => this._deliver("pong"), 5);
        return;
      }
      let m: any = null;
      try { m = JSON.parse(String(data)); } catch { return; }
      if (m?.type === "backfill") {
        const all = bySeq(m.fromSeq, m.toSeq);
        const chunk = all.slice(0, BACKFILL_CHUNK);
        const reply = { type: "backfill", requestId: m.requestId, fromSeq: m.fromSeq, toSeq: m.toSeq, complete: chunk.length === all.length, records: chunk };
        events.push({ t: Date.now(), ev: "req", from: m.fromSeq, to: m.toSeq });
        setTimeout(() => {
          events.push({ t: Date.now(), ev: "reply", n: chunk.length });
          this._deliver(JSON.stringify(reply));
        }, backfillMs);
      }
    }
    close(code = 1000, reason = "") {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      live.delete(this);
      setTimeout(() => this.onclose?.({ type: "close", code, reason, wasClean: code === 1000 }), 0);
    }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true; }
  }

  const ledgerThreads = (ownerId: string, conversationId: string) =>
    agents().map((a) => ({
      ownerId,
      threadId: a.agentId,
      conversationId,
      description: a.title,
      placement: "cloud",
      agentType: "general",
      status: "running",
      attemptGeneration: 1,
      createdAt: a.createdAtMs,
      updatedAt: a.updatedAtMs,
    }));
  const ledgerValue = (view: string, ownerId: string, conversationId: string) => {
    const threads = ledgerThreads(ownerId, conversationId);
    if (view === "agentThreads.running" || view === "agentThreads.recent") return threads;
    if (view === "agentThreads.links") return threads.map((thread: { threadId: string }) => ({ threadId: thread.threadId }));
    return { threads, hasMore: false };
  };

  g.WebSocket = function (url: string, protocols?: string | string[]) {
    return /\/conversations\/[^/]+\/socket/.test(String(url)) ? new ReplaySocket(String(url)) : new Real(url, protocols);
  };
  if (agentCount > 0) answerLedgerViews(g, Real, ledgerValue);
  Object.assign(g.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });

  g.__stellaReplay = {
    pause() { paused = true; if (timer) clearTimeout(timer); timer = null; },
    resume() { paused = false; schedule(); },
    /** The next `n` records at once, each as its own frame (what a reconnect's replay does). */
    burst(n: number) {
      for (let i = 0; i < n && next < records.length; i++) {
        const r = records[next]!;
        next += 1;
        sent += 1;
        broadcast({ type: "record", ...r });
      }
    },
    state: () => ({ next, sent, total: records.length, paused, sockets: live.size, head: head() }),
    /** Each open, request for older records and its answer so far, then forgotten. */
    events: () => events.splice(0),
  };
  console.info(`[replay] ${records.length} records, starting at ${next} (seq ${head()}), speed ${speed}`);
}

/** The recording's own agent titles, newest first. */
function agentTitles(records: Rec[]): string[] {
  const titles: string[] = [];
  for (let i = records.length - 1; i >= 0; i--) {
    const event = (records[i] as any).card?.event;
    const title = event?.type === "agent-started" ? event.payload?.description : undefined;
    if (typeof title === "string" && title && !titles.includes(title)) titles.push(title);
  }
  return titles.length > 0 ? titles : ["Background agent"];
}

/**
 * The agent ledger views (`agentThreads.running` / `.recent` / `.links` / `.forConversation`) the backend's live socket is
 * asked for, answered by the replay. The backend client keeps the socket class it found at load,
 * before the replay, so this works on that class (js/polyfills.ts) and on the native socket events.
 * A thread belongs to the signed-in owner, which the socket's own values name (`ownerId`), so the
 * replay's answer goes out again once that is known.
 */
function answerLedgerViews(g: any, Socket: any, value: (view: string, ownerId: string, conversationId: string) => unknown) {
  const LEDGER = new Set(["agentThreads.running", "agentThreads.recent", "agentThreads.links", "agentThreads.forConversation"]);
  const subs = new Map<string, { socket: number; view: string; conversationId: string }>();
  let ownerId: string | null = null;
  const nativeEvent = g.__wsEvent;
  const deliver = (key: string) => {
    const sub = subs.get(key);
    if (!sub || !ownerId) return;
    const id = key.slice(key.indexOf(":") + 1);
    nativeEvent(sub.socket, "message", JSON.stringify({ t: "value", id, value: value(sub.view, ownerId, sub.conversationId) }));
  };
  const send = Socket.prototype.send;
  Socket.prototype.send = function (this: any, data: unknown) {
    if (typeof data === "string" && /\/owners\/me\/live/.test(String(this.url))) {
      let frame: any = null;
      try { frame = JSON.parse(data); } catch {}
      const key = `${this._id}:${frame?.id}`;
      if (frame?.t === "sub" && LEDGER.has(frame.view)) {
        subs.set(key, { socket: this._id, view: frame.view, conversationId: frame.args?.conversationId ?? "" });
        setTimeout(() => deliver(key), 0);
      }
      if (frame?.t === "unsub") subs.delete(key);
    }
    return send.call(this, data);
  };
  g.__wsEvent = (id: number, kind: string, a?: any, b?: any) => {
    if (kind === "message" && typeof a === "string") {
      if (!ownerId) {
        const owner = /"ownerId":"([^"]+)"/.exec(a)?.[1];
        if (owner) {
          ownerId = owner;
          console.info(`[replay] agent ledger views answered for their owner (${subs.size} open)`);
          setTimeout(() => subs.forEach((_, key) => deliver(key)), 0);
        }
      }
      if (a.includes('"t":"value"')) {
        let frame: any = null;
        try { frame = JSON.parse(a); } catch {}
        const key = `${id}:${frame?.id}`;
        if (frame?.t === "value" && subs.has(key)) {
          if (ownerId) deliver(key);
          return;
        }
      }
    }
    return nativeEvent(id, kind, a, b);
  };
}
