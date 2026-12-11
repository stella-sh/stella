import { useCallback, useEffect, useRef, useState } from "react";
import { dispatchComposeText } from "@/shared/lib/stella-orb-chat";
import { Button, IconButton, Icons, StellaMark } from "../../kit";
import { engine } from "../../kit/engine";
import { parseColorOr } from "@stella/theme";
import { derive, hex, layer, mix, radius, useTokens, type Tokens } from "../../theme";
import { useWindowKeys } from "../window-keys";

const PILL_OFFSET = 8;
const VIEWPORT_MARGIN = 6;
const MIN_CHARS = 2;
const COPIED_RESET_MS = 1200;
const SCROLL_PROBE_MS = 100;
const MAIN_WINDOW = "main";

type Rect = { x: number; y: number; w: number; h: number };
type ChipState = { n: number | null; text: string; rect: Rect; clearCanvas?: () => void };
type Size = { w: number; h: number };

let pointerOnChip = false;

type CanvasSelection = { text: string; rect: Rect; clear: () => void } | null;
const canvasListeners = new Set<(s: CanvasSelection) => void>();

/** A main-window canvas page's `stella:canvas-selection`, its rect already in window points. */
export function publishCanvasSelection(selection: CanvasSelection): void {
  for (const listener of canvasListeners) listener(selection);
}

/** Centred over the selection (below it when there's no room above), kept inside the window by the group's own measured size. */
const placeGroup = (r: Rect, size: Size) => {
  const maxLeft = window.innerWidth - size.w - VIEWPORT_MARGIN;
  const left = Math.max(VIEWPORT_MARGIN, Math.min(r.x + r.w / 2 - size.w / 2, maxLeft));
  const naturalTop = r.y - size.h - PILL_OFFSET;
  const top = naturalTop < VIEWPORT_MARGIN ? r.y + r.h + PILL_OFFSET : naturalTop;
  return { left, top: Math.max(VIEWPORT_MARGIN, Math.min(top, window.innerHeight - size.h - VIEWPORT_MARGIN)) };
};

const chipState = (n: number | null, text: string, rect: Rect | undefined, clearCanvas?: () => void): ChipState | null => {
  if (!rect || text.trim().length < MIN_CHARS || (rect.w === 0 && rect.h === 0)) return null;
  return { n, text, rect, clearCanvas };
};

const over = (fg: string, bg: string) => {
  const a = parseColorOr(fg);
  const b = parseColorOr(bg);
  const ch = (x: number, y: number) => x * a.a + y * (1 - a.a);
  return hex(`rgb(${ch(a.r, b.r)}, ${ch(a.g, b.g)}, ${ch(a.b, b.b)})`);
};

const chipLook = (tk: Tokens) =>
  derive(tk, "ask-stella-selection-chip", (t) => {
    const surface = t.vars["--overlay-surface"]!;
    return {
      rest: over(surface, t.c.background),
      hover: over(mix(t.c.foreground, 6, surface), t.c.background),
      press: over(mix(t.c.foreground, 10, surface), t.c.background),
      border: t.vars["--overlay-border"]!,
      borderStrong: t.vars["--overlay-border-strong"]!,
    };
  });

/** desktop-ui's `AskStellaSelectionChip`: Ask Stella and Copy over the main window's settled text selection, or a canvas page's. */
export function AskStellaSelectionChip() {
  const tk = useTokens();
  const l = chipLook(tk);
  const [chip, setChip] = useState<ChipState | null>(null);
  const [copied, setCopied] = useState(false);
  // The group's laid-out size; until its first layout it is drawn unseen, then placed.
  const [size, setSize] = useState<Size | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chipRef = useRef(chip);
  chipRef.current = chip;

  useEffect(() => {
    setCopied(false);
    if (!chip) pointerOnChip = false;
  }, [chip]);
  useEffect(() => () => void (copiedTimer.current && clearTimeout(copiedTimer.current)), []);

  useEffect(() => {
    const offSelection = stella.on("selection", (e) => {
      if (e.window !== null && e.window !== MAIN_WINDOW) return;
      if ("cleared" in e) {
        if (!pointerOnChip) setChip((current) => (current && current.n !== null ? null : current));
        return;
      }
      setChip(chipState(e.n, e.text, e.rect));
    });
    const onCanvas = (s: CanvasSelection) => setChip((current) => (s ? chipState(null, s.text, s.rect, s.clear) : current && current.n === null ? null : current));
    canvasListeners.add(onCanvas);
    const onResize = () => setChip(null);
    window.addEventListener("resize", onResize);
    return () => {
      offSelection();
      canvasListeners.delete(onCanvas);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const shownN = chip?.n ?? null;
  useEffect(() => {
    if (shownN === null) return;
    const probe = setInterval(() => {
      void stella.engine.selection.get(MAIN_WINDOW).then((s) => {
        const current = chipRef.current;
        if (!current || current.n !== shownN) return;
        const r = s?.rect;
        if (r ? r.x !== current.rect.x || r.y !== current.rect.y : !pointerOnChip) setChip(null);
      });
    }, SCROLL_PROBE_MS);
    return () => clearInterval(probe);
  }, [shownN]);

  useWindowKeys(["Escape"], () => {
    if (!chipRef.current) return false;
    setChip(null);
  });

  const ask = useCallback(() => {
    const current = chipRef.current;
    setChip(null);
    if (!current) return;
    const text = current.text;
    if (current.n === null) current.clearCanvas?.();
    else void stella.engine.blur(MAIN_WINDOW).catch(() => {});
    const chatContext = { window: null, browserUrl: null, selectedText: text, regionScreenshots: [] };
    window.desktop?.capture?.setContext?.(chatContext);
    dispatchComposeText({ text: "", chatContext, selectedText: text });
  }, []);

  const copy = useCallback(async () => {
    const text = chipRef.current?.text;
    if (!text || !(await engine.writeText(text).catch(() => false))) return;
    setCopied(true);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
  }, []);

  if (!chip) return null;
  const at = size ? placeGroup(chip.rect, size) : { left: 0, top: 0 };
  return (
    <row
      key={`${chip.n ?? "canvas"}:${chip.rect.x}:${chip.rect.y}:${size ? "placed" : "measuring"}`}
      id="ask-stella-selection-chip-group"
      fixed
      absolute={{ left: at.left, top: at.top }}
      opacity={size ? undefined : 0}
      inert={size ? undefined : true}
      onSize={(s) => setSize((cur) => (cur && cur.w === s.w && cur.h === s.h ? cur : s))}
      raise={layer.selectionChip}
      align="center"
      gap={2}
      pad={2}
      radius={radius.full}
      fill={l.rest}
      border={l.border}
      shadows={tk.shadow.overlayDrop}
      noWindowDrag
      enter={size ? { opacity: 0, y: 2, dur: 0.12 } : undefined}
      onHover={(inside) => void (pointerOnChip = inside)}
    >
      <Button id="ask-stella-selection-chip" variant="ghost" size="sm" leading={<StellaMark size={14} />} title="Ask Stella about this selection" onPress={ask}>
        Ask Stella
      </Button>
      <IconButton id="ask-stella-selection-copy" size="sm" icon={copied ? Icons.stella.Check : Icons.stella.Copy} label={copied ? "Copied" : "Copy"} onPress={() => void copy()} />
    </row>
  );
}
