import { useState, type ReactNode } from "react";
import { lookMaterial, useLook } from "../looks/seams";
import { IconButton, Icons } from "../kit";
import { APP_TRACKING, derive, fontSize, look, over, radius, useTokens, type Tokens } from "../theme";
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
    >
      <row w="full" maxW={narrow ? undefined : (chat?.composerMaxW ?? COMPOSER_MAX_W)} justify="center" minW={0} enter={ENTER}>
        {children}
      </row>
    </row>
  );
}
export const NOTICE_TITLE = look(fontSize.base, 600, { lh: 1.45 });
export const NOTICE_SUB = look(fontSize.sm, 400, { lh: 1.35 });

export function NoticeRow({ compact, children }: { compact: boolean; children: ReactNode }) {
  if (compact) return <col w="full" mb={8}>{children}</col>;
  return (
    <ComposerAlignedRow>
      <col w="full">{children}</col>
    </ComposerAlignedRow>
  );
}

export function ChooserFrame({ compact, label, dismiss, children }: { compact: boolean; label?: string; dismiss: { label: string; onPress: () => void }; children: ReactNode }) {
  const surface = noticeSurface(useTokens());
  const py = compact ? 10 : 12;
  return (
    <NoticeRow compact={compact}>
      <col role="group" label={label} w="full" gap={10} align="stretch" pt={py + 1} pb={py + 1} pl={(compact ? 10 : 14) + 1} pr={(compact ? 10 : 14) + 1} border={surface.border} radius={compact ? radius.xl : NOTICE_RADIUS} fill={surface.fill} shadows={surface.shadows}>
        {children}
        <box absolute={{ top: compact ? 7 : 9, right: compact ? 7 : 9 }}>
          <IconButton icon={Icons.stella.X} label={dismiss.label} size="sm" onPress={dismiss.onPress} />
        </box>
      </col>
    </NoticeRow>
  );
}

export function NoticeText({ title, description }: { title: string; description?: string }) {
  const t = useTokens();
  return (
    <col grow={1} shrink minW={0}>
      <text {...NOTICE_TITLE} tracking={APP_TRACKING} color={t.c.textStrong}>
        {title}
      </text>
      {description ? (
        <text {...NOTICE_SUB} tracking={APP_TRACKING} color={t.c.textWeak} maxLines={3} truncate mt={2} minW={0}>
          {description}
        </text>
      ) : null}
    </col>
  );
}

