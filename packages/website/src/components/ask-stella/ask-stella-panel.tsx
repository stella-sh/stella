"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type AnimationEvent, type KeyboardEvent, type MouseEvent } from "react";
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

const SUGGESTIONS = ["What can Stella do?", "Does it work with my ChatGPT plan?", "How much does Stella cost?"];
const GREETING = "Hi, I can answer your questions about Stella: what it can do, how it works with your AI plan, pricing, privacy and devices.";

declare global {
  interface Window {
    __askStella?: { sentAt: number; shownAt?: number }[];
  }
}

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
      const link = (event.target as HTMLElement).closest("a");
      if (phone || !link || link.href.startsWith("stella:")) return;
      void keepRequest(ask).then((copied) =>
        setNote(
          platform !== "linux"
            ? "Stella will have it ready when it first opens."
            : copied
              ? "It's copied. Paste it as your first message when Stella opens."
              : null,
        ),
      );
    },
    [ask, phone, platform],
  );
  const open = useCallback(() => {
    void keepRequest(ask).then((copied) =>
      setNote(copied ? "If Stella didn't open, paste it there as your first message. It's copied." : "If Stella didn't open, start it and ask there."),
    );
  }, [ask]);
  return (
    <div className={styles.handoff}>
      <p className={styles.handoffLabel}>Ask Stella in the app</p>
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

const keyed = (items: readonly AskItem[]): Shown[] => {
  let users = 0;
  return items.map((item) => ({ ...item, key: item.kind === "user" ? `user-${users++}` : item.id }));
};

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

const KEYBOARD_KEY = "ask-stella:keyboard";
const KEYBOARD_MIN = 120;
const KEYBOARD_GUESS_MS = 1_000;
const TAP_SLOP = 10;
/** iPhone, iPod, or an iPad asking for the desktop site (which reports itself as a Mac with touch). */
const isIOS = (): boolean =>
  /iP(hone|od|ad)/u.test(navigator.userAgent) || (/Macintosh/u.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

/**
 * iOS Safari reports the keyboard only once it has finished sliding in, and on focus pans the whole page
 * up to show the field. A field focused while it sits far above the screen gives Safari nothing to reveal,
 * so it doesn't pan (React Aria's usePreventScroll relies on the same behaviour).
 */
function usePhoneSheet() {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = panel.current?.parentElement;
    const vv = window.visualViewport;
    if (!root) return;
    const phone = matchMedia("(max-width: 600px)");
    let frame = 0;
    let top = -1;
    let height = -1;
    let typing = false;
    let guessUntil = 0;
    let guessTimer = 0;
    let touch: { x: number; y: number; multi: boolean } | null = null;
    const ios = isIOS();
    let locked: { y: number; body: string; html: string } | null = null;

    const lock = () => {
      if (locked) return;
      const body = document.body;
      const html = document.documentElement;
      locked = { y: window.scrollY, body: body.getAttribute("style") ?? "", html: html.style.overflow };
      html.style.overflow = "hidden";
      body.style.position = "fixed";
      body.style.top = `${-locked.y}px`;
      body.style.left = "0";
      body.style.right = "0";
    };
    const unlock = () => {
      if (!locked) return;
      const { y, body, html } = locked;
      locked = null;
      if (body) document.body.setAttribute("style", body);
      else document.body.removeAttribute("style");
      document.documentElement.style.overflow = html;
      window.scrollTo({ top: y, behavior: "instant" });
    };

    const keyboardGuess = (full: number): number => {
      try {
        const kept = Number(localStorage.getItem(KEYBOARD_KEY));
        if (kept > KEYBOARD_MIN && kept < full - 120) return kept;
      } catch {
        // Storage blocked: guess.
      }
      return Math.round(full * 0.5);
    };

    const write = (nextTop: number, nextHeight: number) => {
      if (nextTop !== top) root.style.setProperty("--ask-vv-top", `${(top = nextTop)}px`);
      if (nextHeight !== height) root.style.setProperty("--ask-vv-height", `${(height = nextHeight)}px`);
    };
    const apply = () => {
      frame = 0;
      if (!phone.matches) return;
      // The layout viewport, which the sheet's fixed root fills. Not innerHeight: Safari shrinks that with the keyboard.
      const full = root.clientHeight;
      if (!vv) {
        write(0, full);
        return;
      }
      const hidden = full - vv.height;
      const keyboard = hidden > KEYBOARD_MIN;
      if (typing && keyboard) {
        try {
          localStorage.setItem(KEYBOARD_KEY, String(Math.round(hidden)));
        } catch {
          // Storage blocked: the guess serves next time too.
        }
      }
      if (keyboard) guessUntil = 0;
      const guessing = typing && !keyboard && performance.now() < guessUntil;
      const nextHeight = keyboard ? (typing ? vv.height : full) : guessing ? full - keyboardGuess(full) : vv.height;
      write(Math.round(vv.offsetTop), Math.round(nextHeight));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(apply);
    };
    const isField = (target: EventTarget | null): target is HTMLTextAreaElement | HTMLInputElement =>
      target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;
    /** Safari scrolls a newly focused field into view; one far above the screen it leaves where it is. */
    const hideForFocus = (field: HTMLElement) => {
      const before = field.style.transform;
      field.style.transform = "translateY(-2000px)";
      requestAnimationFrame(() => {
        field.style.transform = before;
      });
    };
    const onTouchStart = (event: TouchEvent) => {
      const first = event.touches[0];
      if (event.touches.length > 1) {
        if (touch) touch.multi = true;
      } else if (first) touch = { x: first.clientX, y: first.clientY, multi: false };
    };
    const onTouchEnd = (event: TouchEvent) => {
      const field = event.target;
      const start = touch;
      const end = event.changedTouches[0];
      if (event.touches.length === 0) touch = null;
      if (!ios || !phone.matches || !isField(field) || field === document.activeElement || field.disabled) return;
      if (field.value || !start || start.multi || !end) return;
      if (Math.hypot(end.clientX - start.x, end.clientY - start.y) > TAP_SLOP) return;
      event.preventDefault();
      typing = true;
      guessUntil = performance.now() + KEYBOARD_GUESS_MS;
      window.clearTimeout(guessTimer);
      guessTimer = window.setTimeout(schedule, KEYBOARD_GUESS_MS + 50);
      apply();
      hideForFocus(field);
      field.focus({ preventScroll: true });
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!isField(event.target)) return;
      typing = true;
      apply();
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!isField(event.target)) return;
      typing = false;
      guessUntil = 0;
      apply();
    };
    const clear = () => {
      top = -1;
      height = -1;
      root.style.removeProperty("--ask-vv-top");
      root.style.removeProperty("--ask-vv-height");
    };
    const sync = () => {
      if (phone.matches) {
        lock();
        apply();
      } else {
        unlock();
        clear();
      }
    };

    typing = isField(document.activeElement) && root.contains(document.activeElement);
    sync();
    vv?.addEventListener("resize", schedule);
    vv?.addEventListener("scroll", schedule);
    root.addEventListener("touchstart", onTouchStart, { passive: true });
    root.addEventListener("touchend", onTouchEnd, { passive: false });
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    phone.addEventListener("change", sync);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(guessTimer);
      vv?.removeEventListener("resize", schedule);
      vv?.removeEventListener("scroll", schedule);
      root.removeEventListener("touchstart", onTouchStart);
      root.removeEventListener("touchend", onTouchEnd);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      phone.removeEventListener("change", sync);
      unlock();
      clear();
    };
  }, []);
  return panel;
}
export default function AskStellaPanel({ onClose, closing = false }: { onClose: () => void; closing?: boolean }) {
  const { engine, state, failed } = useEngine();
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const shown = useRef(0);
  const scroll = useFollowScroll(scroller, column);
  const { field, form, shell, content: shellContent } = useComposerShell(draft);
  const panel = usePhoneSheet();

  useEffect(() => {
    if (matchMedia("(pointer: fine)").matches) field.current?.focus({ preventScroll: true });
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, field]);

  const engineUsers = useMemo(() => state.items.filter((item) => item.kind === "user").map((item) => item.text), [state.items]);
  const livePending = useMemo(() => unplaced(pending, engineUsers), [pending, engineUsers]);
  if (livePending !== pending) setPending(livePending);

  const [appeared, setAppeared] = useState<ReadonlyMap<string, number>>(() => new Map());
  const unordered = useMemo<Shown[]>(() => {
    const list = keyed(state.items);
    livePending.forEach((sent, i) => list.push({ kind: "user", id: `pending-${sent.id}`, key: `user-${engineUsers.length + i}`, text: sent.text }));
    return list;
  }, [state.items, livePending, engineUsers.length]);
  const order = useMemo(() => {
    let next: Map<string, number> | null = null;
    for (const row of unordered) {
      const known = next ?? appeared;
      if (known.has(row.key)) continue;
      next ??= new Map(appeared);
      next.set(row.key, next.size);
    }
    return next ?? appeared;
  }, [unordered, appeared]);
  if (order !== appeared) setAppeared(order);
  const rows = useMemo(
    () => unordered.map((row, i) => ({ row, i })).sort((a, b) => order.get(a.row.key)! - order.get(b.row.key)! || a.i - b.i).map(({ row }) => row),
    [unordered, order],
  );

  const ready = engine !== null;
  const [initial, setInitial] = useState<ReadonlySet<string> | null>(null);
  const [popped, setPopped] = useState<ReadonlySet<string>>(() => new Set());
  if (ready && initial === null) setInitial(new Set(rows.map((row) => row.key)));
  const onPopped = useCallback((key: string) => setPopped((done) => (done.has(key) ? done : new Set(done).add(key))), []);
  const isFresh = (key: string) => initial !== null && !initial.has(key) && !popped.has(key);

  useLayoutEffect(() => {
    if (ready) scroll.snapToEnd();
  }, [ready, scroll.snapToEnd]);

  useEffect(() => {
    const answers = state.items.filter((item) => item.kind !== "user").length;
    if (answers > shown.current) {
      const entry = window.__askStella?.find((timing) => timing.shownAt === undefined);
      if (entry) entry.shownAt = performance.now();
    }
    shown.current = answers;
  }, [state.items]);

  const last = rows.at(-1);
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
    setInitial(new Set());
    setPopped(new Set());
    setAppeared(new Map());
    setPending([]);
    void engine.reset();
    field.current?.focus({ preventScroll: true });
  }, [engine, field]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send(draft);
    }
  };

  const empty = rows.length === 0;
  const lastKind = last?.kind ?? "assistant";
  return (
    <div ref={panel} className={styles.panel} role="dialog" aria-label="Ask about Stella" data-closing={closing ? "" : undefined}>
      <header className={styles.header}>
        <StellaMark size={22} />
        <span className={styles.title}>Ask about Stella</span>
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
                  item={{ kind: "error", id: "failed", key: "failed", text: "I can't answer questions right now. Try again later, or download Stella and ask it there." }}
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
          <div ref={shell} className={`composer-shell ${styles.shell}`}>
            <div ref={shellContent} className="composer-shell-content">
              <div ref={form} className="composer-form">
                <div className="composer-model-mention-field">
                  <textarea
                    ref={field}
                    className={`composer-input chat-composer-field chat-composer-textarea ${styles.field}`}
                    rows={1}
                    maxLength={2000}
                    placeholder="Ask about Stella"
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={onKeyDown}
                    aria-label="Your question about Stella"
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