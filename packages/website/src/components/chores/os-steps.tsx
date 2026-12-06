"use client";

import { useId, useState, useSyncExternalStore, type ReactNode } from "react";
import c from "./chore.module.css";

type Os = "mac" | "windows";

const LABEL: Record<Os, string> = { mac: "Mac", windows: "Windows" };

const noSubscribe = () => () => {};
const ownOs = (): Os => (/Windows/i.test(navigator.userAgent) ? "windows" : "mac");

/** Mac and Windows steps as two tabs. Both are in the page; the visitor's own system opens first. */
export function OsSteps({ mac, windows }: { mac: ReactNode; windows: ReactNode }) {
  const detected = useSyncExternalStore(noSubscribe, ownOs, () => "mac" as const);
  const [picked, setOs] = useState<Os | null>(null);
  const os = picked ?? detected;
  const id = useId();
  const panels: Record<Os, ReactNode> = { mac, windows };
  return (
    <div className={c.os}>
      <div className={c.tabs} role="tablist" aria-label="Your computer">
        {(["mac", "windows"] as const).map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`${id}-${key}-tab`}
            aria-controls={`${id}-${key}`}
            aria-selected={os === key}
            tabIndex={os === key ? 0 : -1}
            className={c.tab}
            onClick={() => setOs(key)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              const next = key === "mac" ? "windows" : "mac";
              setOs(next);
              document.getElementById(`${id}-${next}-tab`)?.focus();
            }}
          >
            {LABEL[key]}
          </button>
        ))}
      </div>
      {(["mac", "windows"] as const).map((key) => (
        <div key={key} role="tabpanel" id={`${id}-${key}`} aria-labelledby={`${id}-${key}-tab`} hidden={os !== key} className={c.panel}>
          <h3 className={c.panelTitle}>{key === "mac" ? "On a Mac" : "On Windows"}</h3>
          {panels[key]}
        </div>
      ))}
    </div>
  );
}