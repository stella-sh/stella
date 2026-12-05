import { memo, useEffect, useState } from "react";
import { TRACE_SLOT_MS, type TaskTrace } from "@stella/contracts/backend/activity";
import { useTokens } from "../../theme";

const PITCH = 4;
const LEAD = 7;

export type ThreadState = "work" | "wait" | "paused";

const f1 = (v: number) => v.toFixed(1);

const dotPath = (x: number, y: number, r: number): string => {
  const k = r * 0.5523;
  return `M${f1(x - r)} ${f1(y)}C${f1(x - r)} ${f1(y - k)} ${f1(x - k)} ${f1(y - r)} ${f1(x)} ${f1(y - r)}C${f1(x + k)} ${f1(y - r)} ${f1(x + r)} ${f1(y - k)} ${f1(x + r)} ${f1(y)}C${f1(x + r)} ${f1(y + k)} ${f1(x + k)} ${f1(y + r)} ${f1(x)} ${f1(y + r)}C${f1(x - k)} ${f1(y + r)} ${f1(x - r)} ${f1(y + k)} ${f1(x - r)} ${f1(y)}Z`;
};

export const threadPaths = (trace: TaskTrace, state: ThreadState, nowSlot: number, w: number, h: number): { line: string; pins: string; dots: string } => {
  const n = Math.round(w / PITCH);
  const m = n + LEAD;
  const traceLast = Math.floor(trace.at / TRACE_SLOT_MS);
  const traceFirst = traceLast - trace.acts.length + 1;
  const lastBusy = traceFirst + trace.acts.reduce((last, count, index) => (count > 0 ? index : last), -1);
  const ended = state === "paused";
  const tail = ended ? 3 : 0;
  const end = ended ? Math.min(nowSlot, lastBusy + 1) : nowSlot;
  const live: boolean[] = [];
  const held: boolean[] = [];
  const acts: number[] = [];
  for (let j = 0; j < m; j += 1) {
    const slot = end - m + 1 + j;
    const on = slot >= traceFirst;
    const count = slot <= traceLast && on ? (trace.acts[slot - traceFirst] ?? 0) : 0;
    live.push(on);
    held.push(on && state === "wait" && slot > lastBusy);
    acts.push(Math.min(3, count));
  }
  const X = (i: number) => (i - m + n - tail) * PITCH;
  const seen = (i: number) => X(i) > -PITCH * 2;
  const y0 = h / 2 - 7;
  const depth = (q: number) => 14 * (1 - Math.exp(-q / 7));
  let line = "";
  let pins = "";
  let dots = "";
  let ax = NaN;
  let sx = NaN;
  let q = 0;
  const close = (x: number) => {
    if (!isNaN(ax) && q > 0) {
      const len = 2 * (x - ax);
      const dd = depth(q);
      line += `M${f1(ax)} ${f1(y0)}C${f1(ax + len / 8)} ${f1(y0 + (2 * dd) / 3)} ${f1(ax + (5 * len) / 16)} ${f1(y0 + dd)} ${f1(x)} ${f1(y0 + dd)}`;
    } else if (!isNaN(ax) && x > ax) line += `M${f1(ax)} ${f1(y0)}L${f1(x)} ${f1(y0)}`;
    else if (isNaN(ax) && !isNaN(sx) && q > 0) line += `M${f1(sx)} ${f1(y0 + depth(q))}L${f1(x)} ${f1(y0 + depth(q))}`;
  };
  const reach = (x: number) => {
    if (!isNaN(ax)) {
      const len = x - ax;
      const dd = q === 0 ? 0 : depth(q);
      if (len > 0) line += `M${f1(ax)} ${f1(y0)}C${f1(ax + len / 4)} ${f1(y0 + (4 * dd) / 3)} ${f1(ax + (3 * len) / 4)} ${f1(y0 + (4 * dd) / 3)} ${f1(x)} ${f1(y0)}`;
    } else if (!isNaN(sx) && q > 0) {
      const len = 2 * (x - sx);
      const dd = depth(q);
      line += `M${f1(x)} ${f1(y0)}C${f1(x - len / 8)} ${f1(y0 + (2 * dd) / 3)} ${f1(x - (5 * len) / 16)} ${f1(y0 + dd)} ${f1(sx)} ${f1(y0 + dd)}`;
    }
  };
  for (let i = 0; i <= m; i += 1) {
    const x0 = X(i);
    if (i === m || !live[i]) {
      close(x0);
      ax = sx = NaN;
      q = 0;
      continue;
    }
    if (held[i]) {
      reach(x0);
      if (seen(i)) dots += dotPath(x0 + PITCH / 2, y0, 0.7);
      ax = x0 + PITCH;
      sx = NaN;
      q = 0;
      continue;
    }
    if (isNaN(ax) && isNaN(sx)) sx = x0;
    if (acts[i]! > 0) {
      const xc = x0 + PITCH / 2;
      reach(xc);
      if (seen(i)) pins += dotPath(xc, y0, [0, 1.05, 1.4, 1.75][acts[i]!]!);
      ax = xc;
      q = 0;
    } else q += 1;
  }
  return { line, pins, dots };
};

const useNowSlot = (live: boolean): number => {
  const [slot, setSlot] = useState(() => Math.floor(Date.now() / TRACE_SLOT_MS));
  useEffect(() => {
    if (!live) return;
    let timer: number;
    const arm = () => {
      const now = Date.now();
      setSlot(Math.floor(now / TRACE_SLOT_MS));
      timer = window.setTimeout(arm, TRACE_SLOT_MS - (now % TRACE_SLOT_MS) + 20);
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [live]);
  return slot;
};

export const TaskThread = memo(function TaskThread({ trace, state, w, h }: { trace: TaskTrace; state: ThreadState; w: number; h: number }) {
  const t = useTokens();
  const nowSlot = useNowSlot(state !== "paused");
  const { line, pins, dots } = threadPaths(trace, state, nowSlot, w, h);
  const k = state === "paused" ? 0.6 : 1;
  const ink = t.c.textStrong;
  return (
    <vector
      w={w}
      h={h}
      viewBox={[w, h]}
      cache
      inert
      shrink={false}
      paths={[
        ...(line ? [{ d: line, stroke: ink, strokeWidth: 1, cap: "round" as const, opacity: 0.62 * k }] : []),
        ...(dots ? [{ d: dots, fill: ink, opacity: 0.42 * k }] : []),
        ...(pins ? [{ d: pins, fill: ink, opacity: 0.95 * k }] : []),
      ]}
    />
  );
});