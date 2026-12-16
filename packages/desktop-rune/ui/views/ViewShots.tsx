// Pictures of views for the `view` tool: when an agent saves a view, its host asks for a picture of
// the first screen (host/views/view-shots.ts), and this draws the view in a hidden window the size of
// the side panel, with the same renderer, padding, theme and error bar the user's panel has, waits
// for it to sit still (images in, data loaded, entrances done), captures the window and hands the
// frame and what it drew back to the host. One picture at a time; the window closes after each.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ViewSnapshot } from "@stella/views/session";
import { VIEW_SHOT_HEIGHT, VIEW_SHOT_PAD, VIEW_SHOT_SETTLE_MAX_MS, VIEW_SHOT_SETTLE_MS, VIEW_SHOT_WIDTH, type ViewShotElement } from "@stella/views/shot";
import type { DrawnViewShot, ViewShotJob } from "../../host/views/view-shots";
import { font, fontSize, look, mix, useTokens } from "../theme";
import { PreviewProblem } from "../shell/display/preview-states";
import { ViewRoot } from "./ViewRenderer";
import { openOwnViewDriveLink } from "./view-drive-links";

const NOOP = () => undefined;
/** A picture: nothing in it opens a dialog, takes focus or plays. */
const STILL = { still: true } as const;
const OFF_SCREEN: [number, number] = [-20_000, 0];
/** How long the view may take to draw anything before the picture gives up. */
const DRAW_TIMEOUT_MS = 5_000;
/** A screen counts as still once nothing changed for this long. */
const QUIET_MS = 300;
const TICK_MS = 50;
const PROBLEM = look(fontSize.sm, 400, { lh: 1.5, em: 0, family: font.mono });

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
  const windowId = useMemo(() => `view-shot-${++windows}`, []);
  const [snapshot, setSnapshot] = useState<ViewSnapshot | null>(null);
  const latest = useRef<{ snapshot: ViewSnapshot | null; changedAt: number }>({ snapshot: null, changedAt: Date.now() });

  useEffect(() => {
    const theme = { dark: tk.dark, accent: tk.c.interactive, platform: "desktop" as const };
    // A view the user has open keeps its own room; one only this window shows gets the panel's.
    const shownElsewhere = views.isShown?.(job.filePath) ?? false;
    const release = views.subscribe(job.filePath, theme, (next) => {
      latest.current = { snapshot: next, changedAt: Date.now() };
      setSnapshot(next);
    });
    if (!shownElsewhere) views.viewport(job.filePath, VIEW_SHOT_WIDTH - VIEW_SHOT_PAD * 2, VIEW_SHOT_HEIGHT - VIEW_SHOT_PAD * 2);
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
        const drawn = elements.filter((e) => !e.inert && e.opacity > 0.01 && e.rect[2] >= 1 && e.rect[3] >= 1 && !own.has(e.key ?? ""));
        // Where the content ends: the lowest thing drawn that isn't one of the window's own full-height boxes.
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
      if (current?.tree) {
        firstAt ??= now;
        const quiet = now - changedAt >= QUIET_MS && now - firstAt >= VIEW_SHOT_SETTLE_MS;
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
    // One window per request: the theme it opened with is the picture's.
  }, [job.id]);

  const problem = snapshot?.problem ?? null;
  const tree = snapshot?.tree ?? null;
  return (
    <window id={windowId} kind="background" isolated title="Stella view picture" w={VIEW_SHOT_WIDTH} h={VIEW_SHOT_HEIGHT} position={OFF_SCREEN} bg={tk.c.background} dark={tk.dark}>
      <col id={`${windowId}:frame`} w="full" h="full" fill={tk.c.background}>
        {tree ? (
          <col id={`${windowId}:room`} grow={1} minH={0} w="full" pad={VIEW_SHOT_PAD}>
            <ViewRoot mediaFile={job.filePath} tree={tree} dispatch={NOOP} scope={windowId} front={false} mode={STILL} openDrive={openOwnViewDriveLink} />
          </col>
        ) : problem ? (
          <col id={`${windowId}:room`} grow={1} center pad={24} gap={12}>
            <PreviewProblem error={problem.message} />
          </col>
        ) : null}
        {tree && problem ? (
          <row role="alert" shrink={false} px={12} py={8} gap={8} align="start" fill={mix(tk.c.destructive, 8, tk.c.background)} borderSides={[1, 0, 0, 0]} border={mix(tk.c.destructive, 30, tk.c.background)}>
            <text {...PROBLEM} color={tk.c.foreground} grow={1} maxLines={6} truncate>
              {problem.message}
            </text>
          </row>
        ) : null}
      </col>
    </window>
  );
}
