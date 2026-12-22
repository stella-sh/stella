import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { drawnPartsModule, PART_PROBLEM_LABEL, type DrawnPart as Part } from "@stella/contracts/drawn-parts";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";
import { endsSolid, fitDrawnPart, isCompactPart } from "@stella/views/layout";
import type { ViewChild, ViewNode } from "@stella/views/protocol";
import { useT } from "@/shared/i18n";
import { assistantBubbleSurface, SurfaceScope, useTokens } from "../theme";
import { useChatSurfaceLook } from "../chat/chat-text";
import { inlineViewPath } from "../chat/inline-views";
import { InlineViewHold, InlineViewNote, useInlineRun, type InlineProblem } from "./InlineView";
import { rememberedHeight, rememberHeight } from "./inline-view-memory";
import { viewDriveOpener } from "./view-drive-links";
import { ViewRoot, type ViewRenderMode } from "./ViewRenderer";
import { viewStopped } from "./ViewProblemNote";

// Nothing caps a part's height: it is part of the text, and the chat scrolls.
const UNCAPPED_H = 100_000;
const PART_HOLD_H = 28;
const FLOWING: ViewRenderMode = { sealed: true, flowing: true };

type IndexedPart = Part & { index: number };
type Run = ReturnType<typeof useInlineRun> & { filePath: string; openDrive: ReturnType<typeof viewDriveOpener>; onCompact?: (index: number, compact: boolean) => void };

const RunContext = createContext<Run | null>(null);

const partNode = (tree: ViewChild | null, at: number): ViewNode | null => {
  const node = tree && typeof tree === "object" ? tree.c?.[at] : null;
  return node && typeof node === "object" ? node : null;
};

const partProblem = (node: ViewNode | null): string | null => {
  const label = node?.p?.label;
  return typeof label === "string" && label.startsWith(PART_PROBLEM_LABEL) ? label.slice(PART_PROBLEM_LABEL.length) : null;
};

type DrawnReplyProps = {
  conversationId: string | null;
  messageKey: string;
  parts: readonly IndexedPart[];
  onDropped: (index: number, problem: InlineProblem) => void;
  onCompact?: (index: number, compact: boolean) => void;
  children: ReactNode;
};

/** Runs all the parts drawn in one reply's prose together, so they share their state; each DrawnPart inside draws its own. */
export function DrawnReply(props: DrawnReplyProps) {
  const t = useT();
  if (!globalThis.stella.views) {
    return (
      <RunContext.Provider value={null}>
        <col w="full">
          {props.children}
          <InlineViewNote text={t("app.chat.inlineView.unavailable")} />
        </col>
      </RunContext.Provider>
    );
  }
  return <DrawnReplyRun {...props} />;
}

function DrawnReplyRun({ conversationId, messageKey, parts, onDropped, onCompact, children }: DrawnReplyProps) {
  const t = useT();
  const key = JSON.stringify(parts);
  // Parts that don't compile are left out one at a time, so the others still draw.
  const [without, setWithout] = useState<{ key: string; parts: ReadonlySet<number> }>({ key, parts: new Set() });
  const out = without.key === key ? without.parts : NONE;
  const module = useMemo(() => drawnPartsModule(parts, out), [key, out]);
  const first = parts[0]!.index;
  const filePath = useMemo(() => inlineViewPath(conversationId, messageKey, first, out.size > 0 ? `parts-${[...out].join("-")}` : "parts"), [conversationId, messageKey, first, out]);
  const run = useInlineRun({ filePath, title: "", source: module.source, maxHeight: UNCAPPED_H });
  const { snapshot, live, problem, tree } = run;
  const drop = useCallback((at: number, why: InlineProblem) => onDropped(parts[at]!.index, why), [key, onDropped]);
  useEffect(() => {
    if (!problem || tree) return;
    const at = problem.phase === "compile" && problem.line ? module.partAtLine(problem.line) : -1;
    if (at >= 0 && !out.has(at) && out.size + 1 < parts.length) {
      drop(at, problem);
      setWithout({ key, parts: new Set(out).add(at) });
    } else parts.forEach((_, i) => drop(i, problem));
  }, [problem, tree, module, out, key, drop]);
  useEffect(() => {
    if (!live) return;
    parts.forEach((_, i) => {
      const message = partProblem(partNode(tree, i));
      if (message) drop(i, { phase: "render", message });
    });
  }, [live, tree, key, drop]);
  const openDrive = useMemo(() => viewDriveOpener(isRemoteConversation(conversationId) ? conversationId : null), [conversationId]);
  return (
    <RunContext.Provider value={{ ...run, filePath, openDrive, onCompact }}>
      <col w="full" onSize={run.measure} {...run.keys}>
        {children}
        {!tree && run.undrawn ? <InlineViewNote text={t("app.chat.inlineView.didNotLoad")} onRetry={run.retry} scope={run.scope} /> : null}
        {viewStopped(snapshot) ? <InlineViewNote text={t("app.apps.viewStopped")} onRetry={run.restart} scope={run.scope} /> : null}
      </col>
    </RunContext.Provider>
  );
}

const NONE: ReadonlySet<number> = new Set();

/** One drawn part, in the text's own column and type. `at` is its place among the reply's parts, `end` whether the reply ends with it. */
export function DrawnPart({ at, index, end }: { at: number; index: number; end: boolean }) {
  const tk = useTokens();
  const { assistant: bubble } = useChatSurfaceLook();
  const run = useContext(RunContext);
  const node = partNode(run?.tree ?? null, at);
  const fitted = useMemo(() => (node ? fitDrawnPart(node, tk.dark, run!.room) : null), [node, tk.dark, run?.room]);
  const compact = useMemo(() => (fitted ? isCompactPart(fitted) : null), [fitted]);
  const onCompact = run?.onCompact;
  useEffect(() => {
    if (compact !== null) onCompact?.(index, compact);
  }, [compact, onCompact, index]);
  const heightKey = run ? `${run.filePath}#${at}` : "";
  const onDrawn = useCallback((r: { h: number }) => rememberHeight(heightKey, r.h), [heightKey]);
  if (!run) return null;
  if (!fitted) return run.undrawn ? null : <InlineViewHold h={rememberedHeight(heightKey) ?? PART_HOLD_H} />;
  const scope = `${run.scope}-${at}`;
  // The bubble's margin is thinner below than beside, which words even out and a button's or picture's edge doesn't.
  const pb = end && endsSolid(fitted) ? Math.max(0, bubble.px - bubble.py) : 0;
  return (
    <col id={scope} w="full" pb={pb} onHover={run.onHover} onSize={onDrawn}>
      <SurfaceScope fill={assistantBubbleSurface(tk)}>
        <ViewRoot tree={fitted} dispatch={run.dispatch} scope={scope} front={run.front} subscribeCanvas={run.subscribeCanvas} bindCanvas={run.bindCanvas} bodyText={run.bodyText} mode={FLOWING} openDrive={run.openDrive} />
      </SurfaceScope>
    </col>
  );
}