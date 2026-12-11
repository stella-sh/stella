import { useMemo } from "react";
import { getPlatform } from "../../platform/desktop/platform";
import { useLocale } from "../../shared/i18n/I18nProvider";
import { useTokens } from "../../theme/ThemeProvider";
import { useMinute } from "../live";
import type { TopBarParts } from "../types";
import { Ink } from "./ink";
import { BIND_W, hasMargin, roomyMargin, usePageMargin } from "./measures";
import { page, type Page } from "./page";

const STICKER = 38;
/** How far above the top edge the card begins, as it hangs from it. */
const HANG = 10;
const CARD_FOOT = 41;

const CLIP = "M15 5L15 29C15 35 6 35 6 29L6 8C6 2 12.5 2 12.5 8L12.5 27C12.5 30.5 9 30.5 9 27L9 11";

/** A wire paperclip holding the card to the page's top edge. */
function Paperclip({ p }: { p: Page }) {
  const paths = useMemo(
    () => [
      { d: CLIP, stroke: p.ink, strokeWidth: 2.6, opacity: 0.14 },
      { d: CLIP, stroke: p.ring, strokeWidth: 1.7 },
    ],
    [p],
  );
  return <vector absolute={{ left: 5, top: HANG - 7 }} w={22} h={40} viewBox={[22, 40]} paths={paths} rotate={0.1} cache inert noLook enter="none" />;
}

/** Today's date as a rubber stamp leaves it: boxed, in capitals, not quite level. */
function DateStamp({ p }: { p: Page }) {
  const locale = useLocale();
  const now = useMinute();
  const day = Math.floor((now - new Date(now).getTimezoneOffset() * 60_000) / 86_400_000);
  const stamped = useMemo(() => new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short" }).format(new Date(day * 86_400_000 + 43_200_000)), [locale, day]);
  return (
    <box px={8} py={3} rotate={-0.045} opacity={0.86} inert>
      <Ink shape="box" ink={p.stamp} weight={1.2} wander={0.5} still />
      <text size={11} weight={700} tracking={1.1} textCase="upper" color={p.stamp} nowrap>
        {stamped}
      </text>
    </box>
  );
}

/**
 * What the top bar holds, as things attached to the page: Stella's mark a round sticker heading
 * the margin with the day stamped beside it, and every other control on one index card clipped to
 * the top edge.
 */
export function Clipped({ parts }: { parts: TopBarParts }) {
  const t = useTokens();
  const p = page(t);
  const margin = usePageMargin();
  const c = parts.controls;
  const mac = getPlatform() === "darwin";
  const stickerLeft = hasMargin(margin) ? Math.round((BIND_W + 96 - STICKER) / 2) : BIND_W + 6;
  return (
    <>
      <row absolute={{ left: stickerLeft, top: 7 }} h={STICKER} gap={12} align="center">
        {c.stella}
        {roomyMargin(margin) ? <DateStamp p={p} /> : null}
      </row>
      <row id="sketchbook-card" absolute={{ right: 14, top: -HANG }} h={HANG + CARD_FOOT} pt={HANG + 5} pb={4} pl={30} pr={8} gap={2} align="center" noWindowDrag>
        <Ink shape="box" ink={p.ink} weight={1.4} wash={p.sheet} hatch={p.pencil} depth={4} boil={0.75} />
        <Paperclip p={p} />
        {mac ? c.window : null}
        {c.notifications}
        {c.schedule}
        {c.update}
        {c.models}
        {c.account}
        {c.settings}
        {mac ? null : c.window}
      </row>
    </>
  );
}
