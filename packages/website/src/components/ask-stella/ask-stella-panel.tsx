"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type AnimationEvent, type KeyboardEvent, type MouseEvent, type RefObject } from "react";
import { DownloadButton, usePlatform } from "@/components/download-button";
import { isPhonePlatform } from "@/lib/platform";
import { Rich, manrope } from "@/components/stella-demo/demo-view";
import { APP_TIMING } from "@/components/stella-demo/app-timing.generated";
import { StellaMark } from "@/components/stella-mark";
import { readBackendUrl } from "@/lib/backend-url";
import { SITE_GUIDE_LIMITS } from "@stella/contracts/site-guide";
import type { AskEngine, AskItem, AskState } from "./engine";
import { InlineWorkingIndicator, useIndicatorPhase } from "./working-indicator";
import { useFollowScroll } from "./use-follow-scroll";
import { useComposerShell } from "./use-composer-shell";
import styles from "./ask-stella.module.css";

const SUGGESTIONS = ["Can you sort out my Downloads folder?", "Do you work with my ChatGPT plan?", "What do you cost?"];
const GREETING = "Hi, I'm Stella. Ask me anything about what I can do for you, how I work, or what I cost.";

declare global {
  interface Window {
    /** Timings of this page's questions (sent → first words shown), for the site's own checks. */
    __askStella?: { sentAt: number; shownAt?: number }[];
  }
}

/** One engine per tab, kept while the panel is closed, so reopening it shows the same chat. */
let sharedEngine: Promise<AskEngine> | null = null;
const openShared = (backend: string): Promise<AskEngine> =>
  (sharedEngine ??= import("./engine")
    .then(({ openAskEngine }) => openAskEngine(backend))
    .catch((error: unknown) => {
      sharedEngine = null;
      throw error;
    }));

function useEngine() {
  const [engine, setEngine] = useState<AskEngine | null>(null);
  const [state, setState] = useState<AskState>({ items: [], busy: false, activity: "thinking" });
  const [backend] = useState(readBackendUrl);
  const [loadFailed, setFailed] = useState(false);
  const failed = loadFailed || !backend;
  useEffect(() => {
    let off = () => {};
    let live = true;
    if (!backend) return;
    openShared(backend)
      .then((opened) => {
        if (!live) return;
        setEngine(opened);
        off = opened.subscribe(setState);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
      off();
    };
  }, [backend]);
  return { engine, state, failed };
}

/** Keeps the request where the app can't lose it: the clipboard, and this site's storage. */
const keepRequest = async (ask: string): Promise<boolean> => {
  try {
    localStorage.setItem("ask-stella:first-request", ask);
  } catch {
    // Private mode: the clipboard still has it.
  }
  return navigator.clipboard?.writeText(ask).then(
    () => true,
    () => false,
  ) ?? false;
};

function HandOff({ ask }: { ask: string }) {
  const platform = usePlatform();
  const phone = isPhonePlatform(platform);
  const [note, setNote] = useState<string | null>(null);
  const download = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      // On a phone the button copies a download link to send to a computer instead.
      const link = (event.target as HTMLElement).closest("a");
      if (phone || !link || link.href.startsWith("stella:")) return;
      // Windows and Mac downloads carry the request into the first run; Linux installs may not.
      void keepRequest(ask).then((copied) =>
        setNote(
          platform !== "linux"
            ? "I'll have it ready when I first open."
            : copied
              ? "It's copied. Paste it as your first message when I open."
              : null,
        ),
      );
    },
    [ask, phone, platform],
  );
  // The link itself opens Stella (the system hands stella:// to the app); this keeps a copy in case.
  const open = useCallback(() => {
    void keepRequest(ask).then((copied) =>
      setNote(copied ? "If I didn't open, paste it there as your first message. It's copied." : "If I didn't open, start me and ask again."),
    );
  }, [ask]);
  return (
    <div className={styles.handoff}>
      <p className={styles.handoffLabel}>Ask me in the app</p>
      <p className={styles.handoffAsk}>{ask}</p>
      <div className={styles.handoffActions} onClickCapture={download}>
        <DownloadButton desktopOnly ask={ask} />
        {phone ? null : (
          <a className={styles.openLink} href={`stella://ask?text=${encodeURIComponent(ask)}`} onClick={open}>
            I have Stella
          </a>
        )}
      </div>
      <p className={styles.handoffNote} aria-live="polite">
        {note}
      </p>
    </div>
  );
}

type Shown = AskItem & { key: string };

type Pending = { id: number; text: string; after: number };
let pendingIds = 0;

/** The sent messages the engine doesn't have yet: each is matched to a user message at or after its place. */
const unplaced = (pending: Pending[], users: readonly string[]): Pending[] => {
  if (pending.length === 0) return pending;
  const used = new Set<number>();
  const left = pending.filter((sent) => {
    for (let i = sent.after; i < users.length; i += 1) {
      if (!used.has(i) && users[i] === sent.text) {
        used.add(i);
        return false;
      }
    }
    return true;
  });
  return left.length === pending.length ? pending : left;
};

/**
 * Rows keyed so a bubble keeps its element from the moment it's sent: user rows by their place among the
 * user's messages (the optimistic row and the stored one share it), replies by their entry. A changed key
 * would remount the row and replay its entrance.
 */
const keyed = (items: readonly AskItem[]): Shown[] => {
  let users = 0;
  return items.map((item) => ({ ...item, key: item.kind === "user" ? `user-${users++}` : item.id }));
};

/** desktop-rune ChatTimeline's gaps: 8 between the user's own run, 6 between Stella's, 20 between turns. */
const gapBefore = (previous: AskItem["kind"] | undefined, kind: AskItem["kind"]): number => {
  if (!previous) return 0;
  if (kind === "user") return previous === "user" ? APP_TIMING.userRunGap : APP_TIMING.rowGap;
  return previous === "user" ? APP_TIMING.rowGap : APP_TIMING.assistantRunGap;
};

const Row = memo(function Row({ item, gap, fresh, onPopped }: { item: Shown; gap: number; fresh: boolean; onPopped: (key: string) => void }) {
  const popped = useCallback(
    (event: AnimationEvent<HTMLDivElement>) => {
      if (event.animationName.endsWith("bubble-pop")) onPopped(item.key);
    },
    [item.key, onPopped],
  );
  if (item.kind === "user") {
    return (
      <div className={`event-row event-row--user${fresh ? " event-row--user--just-sent" : ""}`} style={{ marginTop: gap }} onAnimationEnd={fresh ? popped : undefined}>
        <div className="event-item user">
          <div className="event-user-body">
            <div className="event-body chat-bubble-text">{item.text}</div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className={`event-row event-row--assistant${fresh ? " event-row--assistant--just-arrived" : ""}`} style={{ marginTop: gap }} onAnimationEnd={fresh ? popped : undefined}>
      <div className="event-item assistant">
        <div className="message-line message-line--assistant">
          <div className={`assistant-message-text chat-bubble-text ${item.kind === "error" ? styles.error : ""}`}>
            <Rich text={item.text} links />
          </div>
        </div>
        {item.kind === "assistant" && item.ask ? <HandOff ask={item.ask} /> : null}
      </div>
    </div>
  );
});

const GREETING_ITEM: Shown = { kind: "assistant", id: "greeting", key: "greeting", text: GREETING };

/** On a phone the sheet fits the visible viewport, so the keyboard never covers the composer. */
function useVisualViewportFit(panel: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const root = panel.current?.parentElement;
    const vv = window.visualViewport;
    if (!root || !vv) return;
    const phone = matchMedia("(max-width: 600px)");
    const fit = () => {
      if (!phone.matches) {
        root.style.removeProperty("top");
        root.style.removeProperty("height");
        root.style.removeProperty("bottom");
        return;
      }
      root.style.top = `${vv.offsetTop}px`;
      root.style.height = `${vv.height}px`;
      root.style.bottom = "auto";
    };
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    phone.addEventListener("change", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
      phone.removeEventListener("change", fit);
      root.style.removeProperty("top");
      root.style.removeProperty("height");
      root.style.removeProperty("bottom");
    };
  }, [panel]);
}

export default function AskStellaPanel({ onClose, closing = false }: { onClose: () => void; closing?: boolean }) {
  const { engine, state, failed } = useEngine();
  const [draft, setDraft] = useState("");
  /** Messages just sent, drawn at once, until the engine has them in the chat. */
  const [pending, setPending] = useState<Pending[]>([]);
  const panel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const shellContent = useRef<HTMLDivElement>(null);
  const shown = useRef(0);
  const scroll = useFollowScroll(scroller, column);
  const expanded = useComposerShell(field, form, shell, shellContent, draft);
  useVisualViewportFit(panel);

  useEffect(() => {
    // A phone's keyboard would cover half the sheet before the visitor has read it.
    if (matchMedia("(pointer: fine)").matches) field.current?.focus({ preventScroll: true });
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const engineUsers = useMemo(() => state.items.filter((item) => item.kind === "user").map((item) => item.text), [state.items]);
  // Worked out in render, so a message the engine has just placed is never drawn twice for a frame.
  const livePending = useMemo(() => unplaced(pending, engineUsers), [pending, engineUsers]);
  useEffect(() => {
    if (livePending.length !== pending.length) setPending(livePending);
  }, [livePending, pending.length]);

  // Rows hold the order they first appeared in, as the desktop chat does (`keepRepliesBelowQueuedMessages`):
  // a message sent while Stella was answering stays where it was drawn, and that reply lands below it,
  // though the engine records the reply first.
  const appeared = useRef(new Map<string, number>());
  const rows = useMemo<Shown[]>(() => {
    const list = keyed(state.items);
    livePending.forEach((sent, i) => list.push({ kind: "user", id: `pending-${sent.id}`, key: `user-${engineUsers.length + i}`, text: sent.text }));
    const order = appeared.current;
    for (const row of list) if (!order.has(row.key)) order.set(row.key, order.size);
    return list.map((row, i) => ({ row, i })).sort((a, b) => order.get(a.row.key)! - order.get(b.row.key)! || a.i - b.i).map(({ row }) => row);
  }, [state.items, livePending, engineUsers.length]);

  // Rows already there when the chat opens (or loads back in) appear as they are; rows that arrive pop in.
  const ready = engine !== null;
  const initial = useRef<Set<string> | null>(null);
  const popped = useRef(new Set<string>());
  if (ready && initial.current === null) initial.current = new Set(rows.map((row) => row.key));
  const onPopped = useCallback((key: string) => void popped.current.add(key), []);
  const isFresh = (key: string) => initial.current !== null && !initial.current.has(key) && !popped.current.has(key);

  // The chat opens at its end, with no glide.
  useLayoutEffect(() => {
    if (ready) scroll.snapToEnd();
  }, [ready, scroll.snapToEnd]);

  // Measure the time to Stella's first words for each question.
  useEffect(() => {
    const answers = state.items.filter((item) => item.kind !== "user").length;
    if (answers > shown.current) {
      const entry = window.__askStella?.find((timing) => timing.shownAt === undefined);
      if (entry) entry.shownAt = performance.now();
    }
    shown.current = answers;
  }, [state.items]);

  const last = rows.at(-1);
  // Waiting on Stella while any sent message has no reply after it in the engine's own order (a reply that
  // lands while a later message waits keeps the indicator up for that one, as desktop `turnAfterReply`).
  const waiting = livePending.length > 0 || state.items.at(-1)?.kind === "user";
  const phase = useIndicatorPhase((state.busy || livePending.length > 0) && waiting, !waiting);

  const send = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || !engine) return;
      (window.__askStella ??= []).push({ sentAt: performance.now() });
      scroll.noteSend();
      setDraft("");
      const sent: Pending = { id: ++pendingIds, text: trimmed.slice(0, SITE_GUIDE_LIMITS.messageChars), after: engineUsers.length };
      setPending((list) => [...list, sent]);
      // Never reached the chat (refused, or withdrawn behind a failed reply): the words go back in the field.
      const giveBack = () => {
        setPending((list) => list.filter((item) => item.id !== sent.id));
        setDraft((current) => current || trimmed);
      };
      engine.send(trimmed).then((outcome) => outcome === "withdrawn" && giveBack(), giveBack);
    },
    [engine, engineUsers.length, scroll],
  );

  const reset = useCallback(() => {
    if (!engine) return;
    // A new chat: everything in it arrives fresh.
    initial.current = new Set();
    popped.current.clear();
    appeared.current.clear();
    setPending([]);
    void engine.reset();
    field.current?.focus({ preventScroll: true });
  }, [engine]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send(draft);
    }
  };

  const empty = rows.length === 0;
  const lastKind = last?.kind ?? "assistant";
  return (
    <div ref={panel} className={styles.panel} role="dialog" aria-label="Ask Stella" data-closing={closing ? "" : undefined}>
      <header className={styles.header}>
        <StellaMark size={22} />
        <span className={styles.title}>Stella</span>
        <button type="button" className={styles.iconButton} onClick={reset} disabled={!engine || empty} aria-label="New chat" title="New chat">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 20h9" />
            <path d="M16.4 3.6a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
          </svg>
        </button>
        <button type="button" className={styles.iconButton} onClick={onClose} aria-label="Close" title="Close">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </header>

      <div className={`sd ${manrope.variable} ${styles.chat}`} data-theme="light">
        <div className={`chat-viewport-region ${styles.region}`}>
          <div ref={scroller} className={`session-content ${styles.scroll}`}>
            <div ref={column} className={styles.column} aria-live="polite" aria-relevant="additions">
              <Row item={GREETING_ITEM} gap={0} fresh={false} onPopped={onPopped} />
              {empty ? (
                <ul className={styles.suggestions}>
                  {SUGGESTIONS.map((text) => (
                    <li key={text}>
                      <button type="button" onClick={() => send(text)} disabled={!engine}>
                        {text}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              {rows.map((row, i) => (
                <Row key={row.key} item={row} gap={gapBefore(i === 0 ? "assistant" : rows[i - 1]!.kind, row.kind)} fresh={isFresh(row.key)} onPopped={onPopped} />
              ))}
              {failed ? (
                <Row
                  item={{ kind: "error", id: "failed", key: "failed", text: "I can't answer here right now. Download me and ask me there." }}
                  gap={gapBefore(lastKind, "assistant")}
                  fresh={false}
                  onPopped={onPopped}
                />
              ) : null}
              <InlineWorkingIndicator phase={phase} tool={state.tool} gap={APP_TIMING.rowGap} />
            </div>
          </div>
          <button
            type="button"
            className={styles.jump}
            data-shown={scroll.showJump ? "" : undefined}
            onClick={scroll.jumpToEnd}
            tabIndex={scroll.showJump ? 0 : -1}
            aria-hidden={!scroll.showJump}
            aria-label="Jump to latest"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 5v14M5 12l7 7 7-7" />
            </svg>
          </button>
        </div>

        <form
          className={`composer ${styles.composer}`}
          onSubmit={(event) => {
            event.preventDefault();
            send(draft);
          }}
        >
          <div ref={shell} className={`composer-shell ${styles.shell}`} data-expanded={expanded ? "" : undefined}>
            <div ref={shellContent} className="composer-shell-content">
              <div ref={form} className={`composer-form${expanded ? " expanded" : ""}`}>
                <div className="composer-model-mention-field">
                  <textarea
                    ref={field}
                    className={`composer-input chat-composer-field chat-composer-textarea ${styles.field}`}
                    rows={1}
                    maxLength={2000}
                    placeholder="Ask me anything"
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={onKeyDown}
                    aria-label="Message Stella"
                    enterKeyHint="send"
                  />
                </div>
                <div className="composer-toolbar">
                  <div className="composer-toolbar-left" />
                  <div className="composer-toolbar-right">
                    <button
                      type="submit"
                      className={`chat-composer-icon-button chat-composer-icon-button--submit composer-submit ${styles.submit}`}
                      disabled={!engine || !draft.trim()}
                      aria-label="Send"
                    >
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 19V5M5 12l7-7 7 7" />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </form>
        <p className={styles.fine}>
          Chats are kept to improve Stella. <a href="/privacy">Privacy</a>
        </p>
      </div>
    </div>
  );
}