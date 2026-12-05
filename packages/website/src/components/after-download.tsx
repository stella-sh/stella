"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import s from "./after-download.module.css";

export const AFTER_DOWNLOAD_EVENT = "stella:installer-download";

export type InstallerOs = "mac" | "windows";

export const showAfterDownload = (os: InstallerOs, href: string) => {
  window.dispatchEvent(new CustomEvent(AFTER_DOWNLOAD_EVENT, { detail: { os, href } }));
};

const STEPS: Record<InstallerOs, ReactNode[]> = {
  windows: [
    <>
      Open <b>Stella.exe</b> from your downloads.
    </>,
    <>Stella sets itself up and opens. No admin password needed.</>,
  ],
  mac: [
    <>
      Open <b>Stella-macos.dmg</b> from your downloads.
    </>,
    <>Drag Stella into Applications.</>,
    <>
      Open Stella from Applications and click <b>Open</b> when your Mac asks.
    </>,
  ],
};

export function AfterDownloadHost() {
  const [shown, setShown] = useState<{ os: InstallerOs; href: string } | null>(null);
  const close = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  const dismiss = () => {
    const back = opener.current;
    const inside = !!panel.current && panel.current.contains(document.activeElement);
    setShown(null);
    if (inside && back?.isConnected) back.focus({ preventScroll: true });
  };

  useEffect(() => {
    const onDownload = (event: Event) => {
      const detail = (event as CustomEvent<{ os?: unknown; href?: unknown }>).detail;
      if ((detail?.os === "mac" || detail?.os === "windows") && typeof detail.href === "string") {
        if (document.activeElement instanceof HTMLElement && !panel.current?.contains(document.activeElement)) {
          opener.current = document.activeElement;
        }
        setShown({ os: detail.os, href: detail.href });
      }
    };
    window.addEventListener(AFTER_DOWNLOAD_EVENT, onDownload);
    return () => window.removeEventListener(AFTER_DOWNLOAD_EVENT, onDownload);
  }, []);

  useEffect(() => {
    if (!shown) return;
    close.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [shown]);

  if (!shown) return null;
  return createPortal(
    <div ref={panel} className={s.panel} role="dialog" aria-labelledby="after-download-title" data-testid="after-download">
      <div className={s.head}>
        <p id="after-download-title" className={s.title}>
          Stella is downloading
        </p>
        <button ref={close} type="button" className={s.close} onClick={dismiss} aria-label="Close">
          <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14">
            <path d="M3.5 3.5l9 9m0-9l-9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      <ol className={s.steps}>
        {STEPS[shown.os].map((step, index) => (
          <li key={index}>
            <span>{step}</span>
          </li>
        ))}
      </ol>
      <p className={s.again}>
        Didn&apos;t start? <a href={shown.href}>Download again</a>
      </p>
    </div>,
    document.body,
  );
}