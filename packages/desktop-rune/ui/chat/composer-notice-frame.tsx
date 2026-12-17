import { useState, type ReactNode } from "react";
import { lookMaterial, useLook } from "../looks/seams";
import { derive, over, radius, type Tokens } from "../theme";
import { useComposerFocusReturn } from "./composer-focus-return";
import { COMPOSER_CAPPED_PAD_X, COMPOSER_MAX_W, COMPOSER_NARROW_W } from "./Composer";

/** The radius of cards above the composer, close to the composer's own expanded radius. */
export const NOTICE_RADIUS = radius["3xl"];

/**
 * The surface of a notice that sits above the composer. Messages scroll under the composer stack, so it is always
 * opaque: the theme's raised surface laid over the page (and over black or white if the page itself is see-through).
 */
export const noticeSurface = (t: Tokens) =>
  derive(t, "chat:notice-surface", (k) =>
    lookMaterial(k, "panel", {
      fill: over(over(k.c.surfaceRaised, k.c.background), k.dark ? "#000000" : "#ffffff"),
      border: k.c.border,
      shadows: k.shadow.md,
    }),
  );

const HIDE_MOTION = { dur: 0.14 } as const;
const ENTER = { opacity: 0, y: 6, dur: 0.2, bounce: 0 } as const;

/**
 * Lines what stacks above the composer up with the composer's glass: the same side inset and width cap (which a look
 * may change), and the whole width less 8 on each side in a narrow window.
 */
export function ComposerAlignedRow({ mb = 10, hidden, children }: { mb?: number; hidden?: boolean; children: ReactNode }) {
  const [narrow, setNarrow] = useState(false);
  const chat = useLook()?.layout?.chat;
  const onFocusWithin = useComposerFocusReturn();
  return (
    <row
      w="full"
      justify="center"
      px={narrow ? 8 : (chat?.composerPadX ?? COMPOSER_CAPPED_PAD_X)}
      mb={mb}
      opacity={hidden ? 0 : 1}
      inert={hidden}
      motion={hidden === undefined ? undefined : HIDE_MOTION}
      onSize={(r) => setNarrow(r.w < COMPOSER_NARROW_W)}
      onFocusWithin={onFocusWithin}
    >
      <row w="full" maxW={narrow ? undefined : (chat?.composerMaxW ?? COMPOSER_MAX_W)} justify="center" minW={0} enter={ENTER}>
        {children}
      </row>
    </row>
  );
}