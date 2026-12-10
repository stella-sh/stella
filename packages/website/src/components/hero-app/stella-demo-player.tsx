"use client";

import { useRef, useState } from "react";
import type { HeroAppUi } from "./app-ui.generated";
import type { PlayerState } from "./app-player";
import type { RowLabels } from "./rows";
import type { AppScript } from "./script";
import { StellaApp, type AppControl } from "./stella-app";
import d from "./stella-demo.module.css";

type Status = "idle" | PlayerState;

/** A guide's example chat: captions over the app, played once when in view, with Pause / Play / Play again under it. */
export function StellaDemoPlayer({
  script,
  appUi,
  locale,
  theme,
  label,
  words,
}: {
  script: AppScript;
  appUi: HeroAppUi;
  locale: string;
  theme: "light" | "dark";
  label: string;
  words: RowLabels & { play: string; pause: string; playAgain: string };
}) {
  const captionRef = useRef<HTMLElement | null>(null);
  const controlRef = useRef<AppControl | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const control = () => {
    const player = controlRef.current;
    if (!player) return;
    if (status === "done") player.replay();
    else if (status === "paused") player.resume();
    else player.pause();
  };
  return (
    <figure className={d.frame} aria-label={label}>
      <p className={d.caption} aria-hidden="true">
        <span ref={captionRef} />
      </p>
      <div className={d.window}>
        <StellaApp script={script} ui={appUi} locale={locale} theme={theme} labels={{ you: words.you, stella: words.stella }} captionRef={captionRef} controlRef={controlRef} onState={setStatus} />
      </div>
      <div className={d.controls} data-status={status}>
        <button type="button" className={d.control} onClick={control} disabled={status === "idle"}>
          {status === "done" ? words.playAgain : status === "paused" ? words.play : words.pause}
        </button>
      </div>
    </figure>
  );
}