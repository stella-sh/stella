import { useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { presentAssistantText } from "@stella/contracts/assistant-internal-text";
import type { EventRowViewModel } from "@/features/chat/conversation-row-types";
import { useTokens } from "../theme";
import { drawReply, hasReplyDrawn, isReplyDrawn, type InlineTheme } from "../views/drawn-ahead";
import { hasInlineViews } from "./inline-views";

type Shown = { rows: EventRowViewModel[]; pending: boolean; olderPending: boolean; newerPending: boolean };

/** Past this a drawing no longer holds its words back: they show, and it joins them when it is done. */
const LONGEST_HOLD_MS = 1_000;

type Drawing = { id: string; messageKey: string; text: string };

const drawings = new WeakMap<EventRowViewModel, Drawing | null>();
/** What a row draws in its prose, or null for a row of plain words. */
const drawingOf = (row: EventRowViewModel): Drawing | null => {
  let known = drawings.get(row);
  if (known === undefined) {
    const text = row.kind === "assistant" && hasInlineViews(row.text) ? presentAssistantText(row.text) : "";
    known = text && row.kind === "assistant" && !row.reminder && !row.welcome ? { id: row.id, messageKey: row.sourceMessageId ?? row.id, text } : null;
    drawings.set(row, known);
  }
  return known;
};

const drawnAt = new WeakMap<EventRowViewModel, string>();
const isRowDrawn = (row: EventRowViewModel, conversationId: string | null, room: number, dark: boolean): boolean => {
  const drawing = drawingOf(row);
  if (!drawing) return true;
  const at = `${room} ${dark}`;
  if (drawnAt.get(row) === at) return true;
  const drawn = isReplyDrawn(drawing.text, conversationId, drawing.messageKey, room, dark);
  if (drawn) drawnAt.set(row, at);
  return drawn;
};

/**
 * The rows the timeline shows: all of them, except that a reply with drawings waits until they are drawn, so its bubble
 * comes in once and at its size. A row on screen is never taken back. `opening` is how many of the last rows a chat
 * mounts at once when it opens.
 */
export function useDrawnRows(rows: EventRowViewModel[], conversationId: string | null | undefined, room: number, opening: number): Shown {
  const tk = useTokens();
  const theme = useMemo<InlineTheme>(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: "desktop" }), [tk]);
  const [step, advance] = useReducer((n: number) => n + 1, 0);
  const seen = useRef<{ conversationId: typeof conversationId; ids: Set<string>; rows: EventRowViewModel[] }>({ conversationId, ids: new Set(), rows: [] });
  if (seen.current.conversationId !== conversationId) seen.current = { conversationId, ids: new Set(), rows: [] };
  const overdue = useRef(new Set<string>());
  const releasedAt = useRef(new Map<string, number>());
  const held = useRef(new Set<string>());

  const conversation = conversationId ?? null;
  const split = useMemo(() => {
    const { ids, rows: before } = seen.current;
    const ready = (row: EventRowViewModel): boolean => overdue.current.has(row.id) || isRowDrawn(row, conversation, room, theme.dark);
    const first = rows.findIndex((row) => ids.has(row.id));
    if (first < 0) {
      // The chat opens, or jumps to another stretch of itself: what mounts at once has to be ready.
      const pending = rows.slice(-opening).some((row) => !ready(row));
      return { rows: pending ? before : rows, pending, olderPending: false, newerPending: false };
    }
    let from = 0;
    for (let i = first - 1; i >= 0 && from === 0; i -= 1) if (!ready(rows[i]!)) from = i + 1;
    // What follows a reply that waits waits with it, except what the user sent.
    let waits = false;
    const shown = rows.filter((row, i) => {
      if (i < from) return false;
      if (i < first || ids.has(row.id)) return true;
      if (!waits && !ready(row)) waits = true;
      return !waits || row.kind === "user";
    });
    return { rows: shown.length === rows.length ? rows : shown, pending: false, olderPending: from > 0, newerPending: waits };
    // `step` says a drawing the refs and the memory know of has landed
  }, [rows, conversation, room, theme.dark, opening, step]);

  // A reply that waited comes in as it shows, not as it landed.
  const revived = useRef(new WeakMap<EventRowViewModel, EventRowViewModel>());
  const shown = useMemo(() => {
    if (held.current.size === 0 && releasedAt.current.size === 0) return split.rows;
    let changed = false;
    const out = split.rows.map((row) => {
      if (row.kind !== "assistant" || row.arrivedAt === undefined) return row;
      if (held.current.has(row.id) && !releasedAt.current.has(row.id)) releasedAt.current.set(row.id, performance.now());
      const arrivedAt = releasedAt.current.get(row.id);
      if (arrivedAt === undefined) return row;
      let next = revived.current.get(row);
      if (!next) revived.current.set(row, (next = { ...row, arrivedAt }));
      changed = true;
      return next;
    });
    return changed ? out : split.rows;
  }, [split.rows]);

  useLayoutEffect(() => {
    if (split.pending) return;
    seen.current = { conversationId, ids: new Set(split.rows.map((row) => row.id)), rows: split.rows };
  }, [split, conversationId]);

  const showing = useMemo(() => new Set(split.rows.map((row) => row.id)), [split.rows]);
  // A row that is in the chat draws itself again at a new width; it only needs a first drawing before it is scrolled to.
  const undrawn = useMemo(
    () =>
      room > 0
        ? rows.filter((row) => {
            if (isRowDrawn(row, conversation, room, theme.dark)) return false;
            const drawing = drawingOf(row)!;
            return !showing.has(row.id) || !hasReplyDrawn(drawing.text, conversation, drawing.messageKey, theme.dark);
          })
        : [],
    // as above
    [rows, showing, conversation, room, theme.dark, step],
  );
  const next = split.pending ? rows.slice(-opening) : rows.filter((row) => !showing.has(row.id));
  const nextIds = next.map((row) => row.id).join("\n");

  useEffect(() => {
    let live = true;
    const soon = new Set(nextIds.split("\n"));
    const awaited: Promise<void>[] = [];
    // The newest first: they are the ones about to be seen.
    for (const row of undrawn.toReversed()) {
      const drawing = drawingOf(row)!;
      const done = drawReply(drawing.text, conversation, drawing.messageKey, room, theme, soon.has(row.id));
      if (soon.has(row.id)) awaited.push(done);
    }
    // What waits shows together, in one go.
    if (awaited.length > 0) void Promise.all(awaited).then(() => {
      if (live) advance();
    });
    return () => {
      live = false;
    };
  }, [undrawn, conversation, room, theme, nextIds]);

  const waiting = split.pending || split.newerPending || split.olderPending;
  useEffect(() => {
    if (!waiting || room <= 0) return;
    for (const id of nextIds.split("\n")) held.current.add(id);
    const timer = setTimeout(() => {
      for (const id of nextIds.split("\n")) overdue.current.add(id);
      advance();
    }, LONGEST_HOLD_MS);
    return () => clearTimeout(timer);
  }, [waiting, nextIds, room]);

  return { ...split, rows: shown };
}
