import "./fake-engine";
import "./setup";
import { createElement, memo, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { dispatchEngineEvent, now, stats } from "../../host/kernel/bridge-io";
import { nodeId, render } from "../../host/reconciler";
import { TRACE, traceRoute } from "../../host/services/trace";
import { ConversationEvents } from "@/app/chat/ConversationEvents";
import { TimelineEndClearanceContext, UnderGlassContext, type LegendContentStyle } from "@/chat/ChatTimeline";
import { useChatScrollManagement } from "@/chat/use-chat-scroll-management";
import { LocalChatStoreProvider } from "@/context/chat-store-context";
import { useConversationMessages } from "@/features/chat/hooks/use-conversation-messages";
import { loadLatestLocalMessages } from "@/features/chat/services/local-message-timeline-store";
import { LocalI18nProvider } from "@/shared/i18n/I18nProvider";
import { SHELL_TOPBAR_HEIGHT } from "@/shell/metrics";
import { ThemeProvider } from "@/theme";
import { fakeStats, scrollTarget } from "./fake-engine";
import { desktopStats, patchMessage, putConversation } from "./fake-desktop";
import { makeConversation, STREAM_SCRIPT } from "./fixtures";

type Chatbench = { lastCommitAt?: number; mode: string; vm: string; shimmed: string[]; native: { run?: { exit?: () => void } } | null; exit: (code?: number) => void };
const cb = (globalThis as { __chatbench?: Chatbench }).__chatbench!;
const env = (process.env ?? {}) as Record<string, string | undefined>;

const A = "chatbench-a";
const B = "chatbench-b";
const A_COUNT = Number(env.CHATBENCH_A ?? 10_000);
const B_COUNT = Number(env.CHATBENCH_B ?? 2_000);
const SWITCHES = Number(env.CHATBENCH_SWITCHES ?? 5);
const PAGES = Number(env.CHATBENCH_PAGES ?? 6);
const STREAM_UPDATES = Number(env.CHATBENCH_STREAM ?? 300);
const STREAM_HZ = 30;
const END_AT = Date.UTC(2026, 11, 5, 18, 0, 0);

const fixtureStart = performance.now();
const conversationA = makeConversation(A, A_COUNT, 0xa11ce, END_AT);
const conversationB = makeConversation(B, B_COUNT, 0xb0b, END_AT - 3_600_000);
putConversation(A, conversationA);
putConversation(B, conversationB);
const fixtureMs = performance.now() - fixtureStart;

const CONTENT_STYLE: LegendContentStyle = {
  maxWidth: "min(50rem, 100%)",
  marginLeft: "auto",
  marginRight: "auto",
  paddingLeft: 24,
  paddingRight: 24,
  paddingTop: SHELL_TOPBAR_HEIGHT + 112,
  paddingBottom: 28,
};

type Live = { conversationId: string; messages: number; hasOlder: boolean; hasNewer: boolean; loadingOlder: boolean; loading: boolean; scrollId: string };
const live: Live = { conversationId: A, messages: 0, hasOlder: false, hasNewer: false, loadingOlder: false, loading: true, scrollId: "" };
const marks: { name: string; at: number }[] = [];
const olderLoads: Promise<boolean>[] = [];
const switchTarget = { current: B };
const switchRef: { current: unknown } = { current: null };

const Bench = memo(function Bench({ conversationId }: { conversationId: string }) {
  const history = useConversationMessages(conversationId);
  const realLoadOlder = history.loadOlder;
  const loadOlder = useCallback(() => {
    const started = realLoadOlder();
    if (started) olderLoads.push(started);
    return started;
  }, [realLoadOlder]);
  const { list } = useChatScrollManagement({
    hasOlderEvents: history.hasOlderMessages,
    isLoadingOlder: history.isLoadingOlder,
    onLoadOlder: loadOlder,
    hasNewerEvents: history.hasNewerMessages,
    isLoadingNewer: history.isLoadingNewer,
    onLoadNewer: history.loadNewer,
    onLoadLatest: history.loadLatest,
    paginationKey: conversationId,
  });
  const count = history.messages.length;
  useLayoutEffect(() => {
    live.conversationId = conversationId;
    live.messages = count;
    live.hasOlder = history.hasOlderMessages;
    live.hasNewer = history.hasNewerMessages;
    live.loadingOlder = history.isLoadingOlder;
    live.loading = history.isInitialLoading;
    live.scrollId = list.scrollId;
    if (count > 0) marks.push({ name: `rows:${conversationId}:${count}`, at: performance.now() });
  });
  return (
    <UnderGlassContext.Provider value>
      <TimelineEndClearanceContext.Provider value={0}>
        <ConversationEvents
          messages={history.messages}
          conversationId={conversationId}
          hasOlderMessages={history.hasOlderMessages}
          hasNewerMessages={history.hasNewerMessages}
          isLoadingOlder={history.isLoadingOlder}
          isLoadingHistory={history.isInitialLoading}
          list={list}
          className="session-content"
          contentContainerStyle={CONTENT_STYLE}
          estimatedItemSize={140}
        />
      </TimelineEndClearanceContext.Provider>
    </UnderGlassContext.Provider>
  );
});

function App() {
  const [conversationId, setConversationId] = useState(A);
  const ref = useRef(null);
  useLayoutEffect(() => {
    switchRef.current = ref.current;
  });
  return (
    <col w="full" h="full" grow={1} minH={0}>
      <box id="chatbench-switch" ref={ref} w={1} h={1} onPress={() => setConversationId(switchTarget.current)} />
      <box grow={1} minH={0} w="full" clip={0}>
        <Bench conversationId={conversationId} />
      </box>
    </col>
  );
}

const root = (): ReactNode =>
  createElement(
    "window",
    { id: "main", dark: true, titlebar: SHELL_TOPBAR_HEIGHT, titlebarControls: false },
    createElement(LocalChatStoreProvider, null, createElement(LocalI18nProvider, null, createElement(ThemeProvider, null, createElement(App)))),
  );

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (v: number[], p: number) => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.round((s.length - 1) * p))]!;
};
const dist = (v: number[]) => ({ n: v.length, p50: r2(pct(v, 0.5)), p95: r2(pct(v, 0.95)), max: r2(v.length ? Math.max(...v) : 0), total: r2(v.reduce((a, b) => a + b, 0)) });

type Span = { start: number; end: number; dur: number; name: string };
let external: Span[] = [];
const timedSync = (name: string, fn: () => void) => {
  const start = performance.now();
  fn();
  const end = performance.now();
  external.push({ start: performance.timeOrigin + start, end: performance.timeOrigin + end, dur: end - start, name });
};

const READ = { get: (k: string) => (k === "reset" ? "1" : null) } as unknown as URLSearchParams;
const traceRows = (): Array<[string, string, number, number, number | string | undefined, number | string | undefined]> => {
  const out = traceRoute(READ) as { enabled: boolean; rows?: Array<[string, string, number, number, number | string | undefined, number | string | undefined]> };
  return out.enabled ? out.rows ?? [] : [];
};

let beats: number[] = [];
let beating = false;
const heartbeat = () => {
  beats = [];
  beating = true;
  let last = performance.now();
  const tick = () => {
    if (!beating) return;
    const t = performance.now();
    beats.push(t - last);
    last = t;
    setTimeout(tick, 16);
  };
  setTimeout(tick, 16);
};

async function settle(quietMs = 150, maxMs = 20_000): Promise<number> {
  const start = performance.now();
  let seen = stats.renders;
  let lastChange = start;
  while (performance.now() - start < maxMs) {
    await sleep(8);
    if (stats.renders !== seen) {
      seen = stats.renders;
      lastChange = performance.now();
    } else if (performance.now() - lastChange >= quietMs) break;
  }
  return lastChange - start;
}

type Scenario = { name: string; begin: number; stats: typeof stats; fake: typeof fakeStats };
const startScenario = (name: string): Scenario => {
  traceRows();
  external = [];
  heartbeat();
  return { name, begin: performance.now(), stats: { ...stats }, fake: { ...fakeStats } };
};

function finishScenario(s: Scenario, extra: Record<string, unknown> = {}) {
  beating = false;
  const wallMs = performance.now() - s.begin;
  const rows = traceRows();
  const tasks: Span[] = [...external];
  const commits: { start: number; end: number; ops: number; bytes: number }[] = [];
  for (const [kind, name, at, dur, a, b] of rows) {
    if (kind === "task") tasks.push({ name, start: at, end: at + dur, dur });
    else if (kind === "commit") commits.push({ start: at, end: at + dur, ops: Number(a ?? 0), bytes: Number(b ?? 0) });
  }
  tasks.sort((x, y) => x.start - y.start);
  const perCommit: number[] = [];
  let acc = 0;
  let ci = 0;
  let orphanCommits = 0;
  commits.sort((x, y) => x.start - y.start);
  for (const t of tasks) {
    acc += t.dur;
    let inside = 0;
    while (ci < commits.length && commits[ci]!.start < t.start) {
      orphanCommits++;
      ci++;
    }
    while (ci < commits.length && commits[ci]!.start >= t.start && commits[ci]!.end <= t.end + 0.01) {
      inside++;
      ci++;
    }
    if (inside > 0) {
      perCommit.push(acc);
      acc = 0;
    }
  }
  orphanCommits += commits.length - ci;
  const d = (k: keyof typeof stats) => stats[k] - s.stats[k];
  return {
    wallMs: r2(wallMs),
    reactCommits: commits.length,
    commitTaskMs: dist(perCommit),
    taskMs: dist(tasks.map((t) => t.dur)),
    commitPhaseMs: dist(commits.map((c) => c.end - c.start)),
    reactTotalMs: r2(tasks.reduce((x, t) => x + t.dur, 0)),
    orphanCommits,
    bridge: { frames: d("frames"), ops: d("ops"), bytes: d("bytes"), commits: d("commits"), events: d("events") },
    heartbeatMs: { ...dist(beats), over33: beats.filter((b) => b > 33.4).length, over50: beats.filter((b) => b > 50).length },
    fakeEngineMs: r2(fakeStats.ms - s.fake.ms),
    ...extra,
  };
}

async function press() {
  const n = nodeId(switchRef.current);
  if (n === undefined) throw new Error("switch node not mounted");
  timedSync("press", () => dispatchEngineEvent({ t: "ev", n, e: "press", seq: 0, at: now() }));
}

async function waitFor(pred: () => boolean, maxMs = 20_000) {
  const start = performance.now();
  while (!pred()) {
    if (performance.now() - start > maxMs) throw new Error("timed out");
    await sleep(4);
  }
}

const scrollTo = (y: number | "end") => {
  const id = live.scrollId || scrollTarget();
  if (!id) throw new Error("no chat scroll box");
  return (globalThis as { stella: { engine: { scroll: { to(target: string, y: number | "end", o?: object): Promise<void> } } } }).stella.engine.scroll.to(id, y, { animate: false });
};

function heap(): Record<string, number> {
  const p = (globalThis as { process?: { memoryUsage?: () => Record<string, number> } }).process;
  const hi = (globalThis as { HermesInternal?: { getInstrumentedStats?: () => Record<string, number> } }).HermesInternal;
  const out: Record<string, number> = {};
  if (cb.vm === "bun" && p?.memoryUsage) {
    const m = p.memoryUsage();
    out.rssMb = r2(m.rss! / 1048576);
    out.heapUsedMb = r2(m.heapUsed! / 1048576);
  }
  const hs = hi?.getInstrumentedStats?.();
  if (hs) {
    if (hs.js_heapSize !== undefined) out.heapSizeMb = r2(hs.js_heapSize / 1048576);
    if (hs.js_allocatedBytes !== undefined) out.heapAllocatedMb = r2(hs.js_allocatedBytes / 1048576);
    if (hs.js_numGCs !== undefined) out.gcs = hs.js_numGCs;
    if (hs.js_gcTime !== undefined) out.gcSec = r2(hs.js_gcTime);
  }
  return out;
}

async function run() {
  const result: Record<string, unknown> = {
    vm: cb.vm,
    mode: cb.mode,
    trace: TRACE,
    shimmed: cb.shimmed,
    fixture: { a: conversationA.length, b: conversationB.length, ms: r2(fixtureMs) },
  };
  const scenarios: Record<string, unknown> = {};
  result.scenarios = scenarios;

  let s = startScenario("coldMount");
  const t0 = performance.now();
  timedSync("render", () => render(root(), { t0: now() }));
  await waitFor(() => live.conversationId === A && live.messages > 0);
  const firstRows = performance.now() - t0;
  await settle();
  scenarios.coldMount = finishScenario(s, { firstRowsMs: r2(firstRows), settledMs: r2(lastCommitSince(t0)), messages: live.messages });

  await sleep(800);
  s = startScenario("switch");
  const switches: { to: string; ms: number; first: boolean }[] = [];
  for (let i = 0; i < SWITCHES; i++) {
    for (const target of [B, A]) {
      switchTarget.current = target;
      const at = performance.now();
      await press();
      await waitFor(() => live.conversationId === target && live.messages > 0);
      await settle();
      switches.push({ to: target, ms: r2(lastCommitSince(at)), first: i === 0 && target === B });
    }
  }
  scenarios.switch = finishScenario(s, { switches: switches.length, settleMs: dist(switches.filter((x) => !x.first).map((x) => x.ms)), firstVisitMs: switches.find((x) => x.first)?.ms });

  await sleep(800);
  s = startScenario("paging");
  const pages: number[] = [];
  for (let i = 0; i < PAGES && live.hasOlder; i++) {
    const requested = olderLoads.length;
    const at = performance.now();
    await scrollTo(0);
    try {
      await waitFor(() => olderLoads.length > requested, 3000);
    } catch {
      break;
    }
    await olderLoads[olderLoads.length - 1];
    await settle();
    pages.push(r2(lastCommitSince(at)));
    await sleep(250);
  }
  scenarios.paging = finishScenario(s, { pages: pages.length, pageSettleMs: dist(pages), retained: live.messages, hasNewer: live.hasNewer });

  if (live.hasNewer) {
    const latest = loadLatestLocalMessages(A);
    if (latest instanceof Promise) await latest;
    await settle();
  }
  await scrollTo("end");
  await settle();
  await sleep(800);

  s = startScenario("streaming");
  const last = conversationA[conversationA.length - 1]!;
  const script = STREAM_SCRIPT.join("");
  const step = Math.max(1, Math.ceil(script.length / STREAM_UPDATES));
  let text = "";
  const period = 1000 / STREAM_HZ;
  const streamStart = performance.now();
  for (let i = 0; i < STREAM_UPDATES; i++) {
    const from = (i * step) % script.length;
    text += script.slice(from, from + step);
    patchMessage(A, { ...last, payload: { ...last.payload, text } });
    const next = streamStart + (i + 1) * period;
    await sleep(Math.max(0, next - performance.now()));
  }
  const streamWall = performance.now() - streamStart;
  await settle();
  scenarios.streaming = finishScenario(s, { updates: STREAM_UPDATES, achievedHz: r2(STREAM_UPDATES / (streamWall / 1000)), finalChars: text.length });

  result.totals = { bridge: { ...stats }, fakeEngine: { ...fakeStats, ms: r2(fakeStats.ms) }, unknownDesktopCalls: Object.fromEntries(desktopStats.unknownCalls) };
  result.memory = heap();
  return result;
}

const lastCommitSince = (at: number) => Math.max(0, (cb.lastCommitAt ?? 0) - at);

run()
  .then(
    (result) => console.log(`CHATBENCH ${JSON.stringify(result)}`),
    (error: unknown) => console.log(`CHATBENCH ${JSON.stringify({ vm: cb.vm, mode: cb.mode, error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error) })}`),
  )
  .finally(() => {
    setTimeout(() => cb.exit(0), 50 + Number(env.CHATBENCH_HOLD_MS ?? 0));
  });