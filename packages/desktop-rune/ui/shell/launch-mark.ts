// index.html's launch screen (`#stella-launch`): the mark, the name and three dots. The host draws
// it as the window's first frame, before the UI has loaded (host/services/launch-frame.ts), and
// LaunchSplash draws it over the shell until the shell is live, so the two meet without a jump.
// Plain modules only: the host loads this before React's app, the theme and the kit.

import { createElement as h, type ReactNode } from "react";
import { mark } from "../kit/icons/catalog.gen";
import { font, fontSize, look, radius } from "../theme/scale";
import { LAUNCH_MARK_SHADOW } from "../theme/launch";

export { LAUNCH_COLORS } from "../theme/launch";

const DOT_LOOP = (delay: number) => ({
  kind: "sequence" as const,
  essential: true,
  period: 1.2,
  delay,
  frames: [
    { at: 0, opacity: 0.2, y: 0 },
    { at: 0.4, opacity: 1, y: -2 },
    { at: 0.8, opacity: 0.2, y: 0 },
    { at: 1, opacity: 0.2, y: 0 },
  ],
});

const NAME = look(fontSize["3xl"], 600, { em: -0.03, lh: 1, family: font.display });

/** The mark, the name and the dots in `fg`, with `below` (LaunchSplash's restart) under them. */
export function launchMark(fg: string, below?: ReactNode): ReactNode {
  const logo = mark.stella;
  return h(
    "col",
    { align: "center", gap: 14, y: -8 },
    h("box", { shadow: [...LAUNCH_MARK_SHADOW], radius: radius.full }, h("icon", { svg: logo.body, name: logo.name, view: logo.view, size: 72 })),
    h("text", { ...NAME, color: fg }, "Stella"),
    h(
      "row",
      { gap: 4, mt: 2, h: 6, opacity: 0.55 },
      [0, 0.18, 0.36].map((delay) => h("box", { key: delay, w: 4, h: 4, radius: radius.full, fill: fg, loop: DOT_LOOP(delay) })),
    ),
    below,
  );
}
