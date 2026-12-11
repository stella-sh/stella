declare global {
  interface Window {
    __stellaStaticHomeKeepInput?: (event: FocusEvent) => void;
    __stellaStaticHandoff?: { at: number; target: "chat" | "none"; chars: number; dx: number; dy: number; dw: number; dh: number };
  }
}

const SHELL_ID = "stella-static-home";
const COMPOSER = '#root [data-rid^="composer-input:"] > textarea';
const ELSEWHERE_MS = 1500;
const GIVE_UP_MS = 20_000;
const GUARD_MS = 15_000;
const SETTLED_MS = 2000;
const LEAVE_MS = 200;

const setNativeValue = (field: HTMLTextAreaElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

const usable = (field: HTMLTextAreaElement) =>
  !field.disabled && !field.closest("[inert]") && field.checkVisibility({ opacityProperty: true, visibilityProperty: true });

const first = (selector: string) => [...document.querySelectorAll<HTMLTextAreaElement>(selector)].find(usable) ?? null;

/** Hands the pre-rendered home's draft, caret and focus to the app's composer once it is on screen (web/static-home/shell.html). */
export function adoptStaticHome(): void {
  const shell = document.getElementById(SHELL_ID);
  const draft = shell?.querySelector("textarea");
  if (!shell || !draft) return;
  const startedAt = performance.now();
  let renderedSince: number | null = null;
  let lastRect = "";

  const stopKeepingInput = () => {
    const keepInput = window.__stellaStaticHomeKeepInput;
    if (keepInput) document.removeEventListener("focusin", keepInput, true);
    window.__stellaStaticHomeKeepInput = undefined;
  };

  const release = (immediate = false) => {
    stopKeepingInput();
    if (immediate) {
      shell.remove();
      return;
    }
    shell.dataset.leaving = "true";
    window.setTimeout(() => shell.remove(), LEAVE_MS);
  };

  const place = (field: HTMLTextAreaElement, text: string, focused: boolean, start: number, end: number) => {
    if (text && !field.value.startsWith(text)) setNativeValue(field, text + field.value);
    if (!focused) return;
    field.focus({ preventScroll: true });
    try {
      field.setSelectionRange(start, end);
    } catch {
      field.setSelectionRange(field.value.length, field.value.length);
    }
  };

  const guard = (text: string, focused: boolean) => {
    let shadow = text;
    let lastWipe = performance.now();
    const until = performance.now() + GUARD_MS;
    const isComposer = (target: EventTarget | null): target is HTMLTextAreaElement => target instanceof HTMLTextAreaElement && target.matches(COMPOSER);
    const restore = (field: HTMLTextAreaElement) => {
      setNativeValue(field, shadow);
      lastWipe = performance.now();
      if (focused) {
        field.focus({ preventScroll: true });
        field.setSelectionRange(shadow.length, shadow.length);
      }
    };
    const onBeforeInput = (event: Event) => {
      if (isComposer(event.target) && shadow && event.target.value === "") restore(event.target);
    };
    const onInput = (event: Event) => {
      if (event.isTrusted && isComposer(event.target)) shadow = event.target.value;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isComposer(event.target) && event.key === "Enter" && !event.shiftKey && !event.isComposing) shadow = "";
    };
    document.addEventListener("beforeinput", onBeforeInput, true);
    document.addEventListener("input", onInput, true);
    document.addEventListener("keydown", onKeyDown, true);
    const check = () => {
      const field = first(COMPOSER);
      if (field && shadow && field.value === "") restore(field);
      const active = document.activeElement;
      if (field && focused && (!active || active === document.body || (active instanceof HTMLTextAreaElement && !usable(active)))) {
        field.focus({ preventScroll: true });
        field.setSelectionRange(field.value.length, field.value.length);
      }
      if (!shadow || performance.now() - lastWipe > SETTLED_MS || performance.now() > until) {
        document.removeEventListener("beforeinput", onBeforeInput, true);
        document.removeEventListener("input", onInput, true);
        document.removeEventListener("keydown", onKeyDown, true);
        return;
      }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  };

  const handOff = (field: HTMLTextAreaElement) => {
    stopKeepingInput();
    const text = draft.value;
    const focused = document.activeElement === draft || shell.dataset.appFocused === "true";
    const from = draft.getBoundingClientRect();
    const to = field.getBoundingClientRect();
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    window.__stellaStaticHandoff = { at: performance.now(), target: "chat", chars: text.length, dx, dy, dw: to.width - from.width, dh: to.height - from.height };
    place(field, text, focused, draft.selectionStart, draft.selectionEnd);
    // When aligned closely with the real composer (or when text was already typed), swap immediately so
    // the static overlay never ghosts over the live textarea during a fade.
    release(text.length > 0 || (Math.abs(dx) <= 4 && Math.abs(dy) <= 4));
    if (text) guard(text, focused);
  };

  let frame = 0;
  let observer: MutationObserver | null = null;
  let elsewhereTimer: ReturnType<typeof setTimeout> | null = null;
  let giveUpTimer: ReturnType<typeof setTimeout> | null = null;
  const stopWaiting = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    observer?.disconnect();
    observer = null;
    if (elsewhereTimer) clearTimeout(elsewhereTimer);
    elsewhereTimer = null;
    if (giveUpTimer) clearTimeout(giveUpTimer);
    giveUpTimer = null;
  };

  const giveUp = () => {
    if (!shell.isConnected) return stopWaiting();
    stopWaiting();
    window.__stellaStaticHandoff = { at: performance.now(), target: "none", chars: draft.value.length, dx: 0, dy: 0, dw: 0, dh: 0 };
    release();
  };

  const check = () => {
    frame = 0;
    if (!shell.isConnected) return stopWaiting();
    const chat = first(COMPOSER);
    if (chat) {
      const r = chat.getBoundingClientRect();
      const rect = `${r.x},${r.y},${r.width},${r.height}`;
      if (rect === lastRect && r.width > 0) {
        stopWaiting();
        return handOff(chat);
      }
      lastRect = rect;
      frame = requestAnimationFrame(check);
      return;
    }
    const hasRoot = Boolean(document.querySelector("#root [data-rid]"));
    if (!hasRoot) {
      renderedSince = null;
      if (elsewhereTimer) {
        clearTimeout(elsewhereTimer);
        elsewhereTimer = null;
      }
    } else if (renderedSince === null) {
      renderedSince = performance.now();
      elsewhereTimer = setTimeout(() => {
        elsewhereTimer = null;
        scheduleCheck();
      }, ELSEWHERE_MS + 16);
    }
    const elsewhere = renderedSince !== null && performance.now() - renderedSince > ELSEWHERE_MS;
    if (elsewhere || performance.now() - startedAt > GIVE_UP_MS) {
      giveUp();
      return;
    }
  };

  const scheduleCheck = () => {
    if (!frame && shell.isConnected) frame = requestAnimationFrame(check);
  };

  const root = document.getElementById("root");
  if (root) {
    observer = new MutationObserver(scheduleCheck);
    observer.observe(root, { childList: true, subtree: true });
  }
  // Independent hard deadline so a failed App chunk / empty #root always releases the shell after GIVE_UP_MS.
  giveUpTimer = setTimeout(giveUp, GIVE_UP_MS);
  scheduleCheck();
}
