"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { StellaMark } from "@/components/stella-mark";
import { useMessages } from "@/i18n/client";
import styles from "./ask-stella.module.css";

const Panel = dynamic(() => import("./ask-stella-panel"), { ssr: false });

const HIDDEN = /^\/(chat|chat-app|maps|challenge|sign-in|auth|join|add-friend|delete-account|crew|billing|canvas|i)(\/|$)/u;
const OPEN_KEY = "ask-stella:open";
const CLOSE_MS = 180;

const warm = () => {
  void import("./ask-stella-panel");
  void import("./engine");
};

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
    memoryOpen = open;
  }
  for (const listener of openListeners) listener();
};
const subscribeOpen = (listener: () => void) => {
  openListeners.add(listener);
  return () => openListeners.delete(listener);
};

export function AskStella() {
  const launcher = useMessages("askStella").launcher;
  const pathname = usePathname() ?? "/";
  const open = useSyncExternalStore(subscribeOpen, () => readOpen() || memoryOpen, () => false);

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
    <div className={styles.root} data-open={open ? "" : undefined} data-closing={closing ? "" : undefined}>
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
          <span>{launcher}</span>
        </button>
      )}
    </div>
  );
}
