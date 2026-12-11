"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { StellaMark } from "@/components/stella-mark";
import styles from "./ask-stella.module.css";

const Panel = dynamic(() => import("./ask-stella-panel"), { ssr: false });

/** Pages that are an app or a frame of their own, where a floating chat doesn't belong. */
const HIDDEN = /^\/(chat|chat-app|maps|challenge|sign-in|auth|join|add-friend|delete-account|crew|billing|canvas)(\/|$)/u;
const OPEN_KEY = "ask-stella:open";
/** The panel's closing animation (ask-stella.module.css `panel-out`). */
const CLOSE_MS = 180;

const warm = () => {
  void import("./ask-stella-panel");
  void import("./engine");
};

// Whether the chat is open lives in this tab's session storage, so it stays open across pages.
const openListeners = new Set<() => void>();
let memoryOpen = false;
const readOpen = (): boolean => {
  try {
    return sessionStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
};
const writeOpen = (open: boolean) => {
  try {
    sessionStorage.setItem(OPEN_KEY, open ? "1" : "0");
  } catch {
    // Storage blocked: it holds for this page only.
    memoryOpen = open;
  }
  for (const listener of openListeners) listener();
};
const subscribeOpen = (listener: () => void) => {
  openListeners.add(listener);
  return () => openListeners.delete(listener);
};

/** "Ask Stella": a floating chat with Stella herself, on every page of the site. */
export function AskStella() {
  const pathname = usePathname() ?? "/";
  const open = useSyncExternalStore(subscribeOpen, () => readOpen() || memoryOpen, () => false);

  // Closing plays the panel out first; the launcher then pops back where the panel came from.
  const [closing, setClosing] = useState(false);
  const [returned, setReturned] = useState(false);
  const timer = useRef(0);
  const close = useCallback(() => {
    if (timer.current) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      writeOpen(false);
      return;
    }
    setClosing(true);
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      setClosing(false);
      setReturned(true);
      writeOpen(false);
    }, CLOSE_MS);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (HIDDEN.test(pathname)) return null;
  return (
    <div className={styles.root} data-open={open ? "" : undefined}>
      {open ? <Panel onClose={close} closing={closing} /> : null}
      {open ? null : (
        <button
          type="button"
          className={styles.launcher}
          data-returned={returned ? "" : undefined}
          onClick={() => writeOpen(true)}
          onPointerEnter={warm}
          onFocus={warm}
        >
          <StellaMark size={20} />
          <span>Ask Stella</span>
        </button>
      )}
    </div>
  );
}
