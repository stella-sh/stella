import { GAME_REVIEW } from "@stella/views/game-review";
import { RunePageFrame } from "./RunePageFrame";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ViewSnapshot } from "@stella/views/session";
import { VIEW_SHOT_HEIGHT, VIEW_SHOT_PAD, VIEW_SHOT_SETTLE_MAX_MS, VIEW_SHOT_SETTLE_MS, VIEW_SHOT_WIDTH, type ViewShotElement } from "@stella/views/shot";
import type { DrawnViewShot, ViewShotJob } from "../../host/views/view-shots";
import { useTokens } from "../theme";
import { ViewRoot } from "./ViewRenderer";
import { HtmlViewFrame, isScriptedPage, nativePageAllowed } from "./HtmlViewFrame";
import { ViewFailed, ViewStoppedNote, viewStopped } from "./ViewProblemNote";
import { ownViewDrive, useOwnViewDriveOpener } from "./view-drive-access";

const NOOP = () => undefined;
const STILL = { still: true } as const;
const PRIVATE_STILL = { still: true, sealed: true } as const;
const OFF_SCREEN: [number, number] = [-20_000, 0];
const DRAW_TIMEOUT_MS = 5_000;
const QUIET_MS = 300;
// A still Rune page signals its first draw; allow the resulting frame to reach the surface.
const RUNE_SETTLE_MS = 120;
const TICK_MS = 50;

let windows = 0;

export const ViewShots = memo(function ViewShots() {
  const views = globalThis.stella.views;
  const [queue, setQueue] = useState<ViewShotJob[]>([]);
  useEffect(() => views?.onShot?.((job) => setQueue((q) => [...q, job])), [views]);
  const done = useCallback((id: string) => setQueue((q) => q.filter((job) => job.id !== id)), []);
  const job = queue[0];
  if (!views || !job) return null;
  return stella.windowPortal(<ShotWindow key={job.id} job={job} onDone={done} />, `view-shot-${job.id}`);
});

function ShotWindow({ job, onDone }: { job: ViewShotJob; onDone: (id: string) => void }) {
  const tk = useTokens();
  const views = globalThis.stella.views!;
  const draft = job.draftTitle !== undefined;
  const windowId = useMemo(() => `view-shot-${++windows}`, []);
  const [snapshot, setSnapshot] = useState<ViewSnapshot | null>(null);
  const latest = useRef<{ snapshot: ViewSnapshot | null; changedAt: number }>({ snapshot: null, changedAt: Date.now() });
  // The same read-only fallback as chat cards. This window is already isolated and off-screen;
  // a game asking for WebGL isn't a failed View and shouldn't be rewritten as 2D.
  const [web, setWeb] = useState(false);
  const painted = useRef<number | null>(null);
  const onShown = useCallback(() => {
    if (!latest.current.snapshot?.rune || painted.current === null) painted.current = Date.now();
  }, []);

  useEffect(() => {
    const theme = { dark: tk.dark, accent: tk.c.interactive, platform: "desktop" as const };
    const shownElsewhere = !draft && views.isShown?.(job.filePath);
    let inset = draft ? 0 : VIEW_SHOT_PAD;
    const receive = (next: ViewSnapshot) => {
      if (!shownElsewhere && inset && (next.rune || (typeof next.tree === "object" && next.tree?.t === "Rune"))) {
        inset = 0;
        views.viewport(job.filePath, VIEW_SHOT_WIDTH, VIEW_SHOT_HEIGHT);
      }
      if (draft && next.game) next = { ...next, game: next.game + GAME_REVIEW };
      latest.current = { snapshot: next, changedAt: Date.now() };
      setSnapshot(next);
    };
    const release = draft
      ? views.subscribePreview(job.filePath, job.id, theme, receive)
      : views.subscribe(job.filePath, theme, receive);
    if (!shownElsewhere && (draft || inset)) views.viewport(job.filePath, VIEW_SHOT_WIDTH - inset * 2, VIEW_SHOT_HEIGHT - inset * 2);
    const startedAt = Date.now();
    let firstAt: number | null = null;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (drawn: DrawnViewShot) => {
      if (finished) return;
      finished = true;
      void views.finishShot(job.id, drawn).finally(() => onDone(job.id));
    };
    const capture = async (current: ViewSnapshot) => {
      try {
        const shot = await stella.engine.control.screenshot(job.png, windowId);
        const elements = await stella.engine.control.elements(windowId).catch(() => []);
        const own = new Set([`${windowId}:frame`, `${windowId}:room`, `${windowId}-root`]);
        // Native Rune stills mark the entire guest inert, including its visible text.
        const drawn = elements.filter((e) => (!e.inert || (draft && current.rune)) && e.opacity > 0.01 && e.rect[2] >= 1 && e.rect[3] >= 1 && !own.has(e.key ?? ""));
        const content = drawn.filter((e) => e.rect[3] < VIEW_SHOT_HEIGHT - 1 && (e.text || e.label || (e.fill && !/^#?(?:[0-9a-f]{6}00|transparent)$/iu.test(e.fill)) || (e.role && e.role !== "group")));
        const contentBottom = content.length ? Math.max(...content.map((e) => e.rect[1] + e.rect[3])) : null;
        const shown: ViewShotElement[] = drawn.map((e) => ({ role: e.role, label: e.label, text: e.text, rect: e.rect }));
        finish({ ok: true, png: shot.path, scale: shot.scale || 1, contentBottom, dark: tk.dark, problem: current.problem ?? null, elements: shown });
      } catch (error) {
        finish({ ok: false, error: `its picture couldn't be taken (${error instanceof Error ? error.message : String(error)})` });
      }
    };
    const tick = () => {
      timer = null;
      if (finished) return;
      const now = Date.now();
      const { snapshot: current, changedAt } = latest.current;
      if (isScriptedPage(current) || (current?.rune && !current.tree)) {
        const page = painted.current;
        if (page !== null) {
          const quiet = now - page >= (current.rune ? RUNE_SETTLE_MS : VIEW_SHOT_SETTLE_MS);
          if (quiet || now - page >= VIEW_SHOT_SETTLE_MAX_MS) return void capture(current);
        } else if (now - startedAt >= DRAW_TIMEOUT_MS) {
          return finish({ ok: false, error: `its page drew nothing within ${DRAW_TIMEOUT_MS / 1000} s` });
        }
      } else if (current?.tree) {
        firstAt ??= now;
        const quiet = draft ? now - changedAt >= RUNE_SETTLE_MS : now - changedAt >= QUIET_MS && now - firstAt >= VIEW_SHOT_SETTLE_MS;
        if (quiet || now - firstAt >= VIEW_SHOT_SETTLE_MAX_MS) return void capture(current);
      } else if (current?.problem && now - changedAt >= QUIET_MS) {
        return void capture(current);
      } else if (now - startedAt >= DRAW_TIMEOUT_MS) {
        return finish({ ok: false, error: `it drew nothing within ${DRAW_TIMEOUT_MS / 1000} s` });
      }
      timer = setTimeout(tick, TICK_MS);
    };
    timer = setTimeout(tick, TICK_MS);
    return () => {
      if (timer) clearTimeout(timer);
      release();
      if (!finished) finish({ ok: false, error: "Stella's window closed before it drew" });
    };
  }, [job.id]);

  const problem = snapshot?.problem ?? null;
  const tree = snapshot?.tree ?? null;
  const theme = useMemo(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: "desktop" as const }), [tk]);
  const page = isScriptedPage(snapshot) ? snapshot : null;
  const onError = (message: string) => {
    if (snapshot) latest.current.snapshot = { ...snapshot, problem: { phase: "render", message } };
    onShown();
  };
  return (
    <window id={windowId} kind="background" isolated title="Stella view picture" w={VIEW_SHOT_WIDTH} h={VIEW_SHOT_HEIGHT} position={OFF_SCREEN} bg={tk.c.background} dark={tk.dark}>
      {/* On Metal, request a composited surface so an isolated window can be copied. */}
      <col id={`${windowId}:frame`} w="full" h="full" fill={tk.c.background} backdropBlur={process.platform === "darwin" ? 1 : undefined}>
        {snapshot?.rune ? (
          <RunePageFrame id={`${windowId}-page`} filePath={job.filePath} snapshot={snapshot} title={job.draftTitle} kind={job.kind} theme={theme} still onShown={onShown} onError={onError} />
        ) : page ? (
          <col id={`${windowId}:room`} grow={1} minH={0} w="full">
            <HtmlViewFrame id={`${windowId}-page`} filePath={job.filePath} snapshot={page} theme={theme}
              still={web || !nativePageAllowed(page) ? "webview" : true} onPainted={(state) => { if (!state.native) setWeb(true); }}
              onShown={onShown} onError={onError} drive={draft ? undefined : ownViewDrive(job.filePath)} />
          </col>
        ) : tree ? (
          <col id={`${windowId}:room`} grow={1} minH={0} w="full" pad={typeof tree === "object" && tree.t === "Rune" ? 0 : VIEW_SHOT_PAD}>
            {draft ? <ViewRoot tree={tree} dispatch={NOOP} scope={windowId} front={false} mode={PRIVATE_STILL} />
              : <SavedTree tree={tree} scope={windowId} filePath={job.filePath} />}
          </col>
        ) : problem ? (
          <col id={`${windowId}:room`} grow={1} center pad={24} gap={12}>
            <ViewFailed />
          </col>
        ) : null}
        {tree && viewStopped(snapshot) ? <ViewStoppedNote id={`${windowId}:stopped`} /> : null}
      </col>
    </window>
  );
}

function SavedTree({ tree, scope, filePath }: { tree: NonNullable<ViewSnapshot["tree"]>; scope: string; filePath: string }) {
  const openDrive = useOwnViewDriveOpener(filePath);
  return <ViewRoot mediaFile={filePath} tree={tree} dispatch={NOOP} scope={scope} front={false} mode={STILL} openDrive={openDrive} />;
}
