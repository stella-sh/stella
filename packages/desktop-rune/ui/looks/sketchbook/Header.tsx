import { useMemo, useState } from "react";
import { Icon } from "../../kit";
import { useViewport } from "../../kit/viewport";
import { useT } from "../../shared/i18n";
import { useTokens } from "../../theme/ThemeProvider";
import type { LookPlace } from "../types";
import { Ink, Marker, useSize } from "./ink";
import { BIND_W, GUTTER, hasMargin, HEAD_H, usePageMargin } from "./measures";
import { page, type Page } from "./page";
import { PaperPatch } from "./Paper";
import { draw, nib } from "./rough";

const FOLD = 16;
const TAB_H = 32;
const RULE_ROOM = 5;
const LINE_ROOM = 6;
const LABELS_FROM_W = 1000;

function Tab({ place, p, bare }: { place: LookPlace; p: Page; bare: boolean }) {
  const [over, setOver] = useState(false);
  const lit = place.open || place.active;
  const ink = lit ? p.noteInk : p.ink;
  return (
    <row
      {...place.button}
      h={FOLD + TAB_H}
      minW={bare ? 38 : undefined}
      pt={FOLD}
      px={bare ? 0 : 12}
      gap={6}
      align="center"
      justify="center"
      shrink={false}
      y={lit ? 7 : over ? 3 : 0}
      motion={{ dur: 0.3, bounce: 0.4 }}
      title={bare && !place.open ? place.label : undefined}
      titleSide="bottom"
      hoverGroup
      onHover={setOver}
    >
      <Ink shape="pill" r={8} ink={ink} weight={1.4} wash={lit ? p.note : p.tab} hatch={p.pencil} depth={3} boil={0.85} />
      {lit ? null : <Marker color={p.marker} opacity={p.markerOpacity} inset={4} />}
      <Icon icon={place.icon} size={15} color={ink} />
      {bare ? null : (
        <text family="Caveat" weight={700} size={19} lineHeight={22} color={ink} nowrap>
          {place.label}
        </text>
      )}
    </row>
  );
}

export function Header({ places }: { places: LookPlace[] }) {
  const tr = useT();
  const t = useTokens();
  const p = page(t);
  const margin = usePageMargin();
  const narrow = !hasMargin(margin);
  const bare = !useViewport((width) => width >= LABELS_FROM_W);
  const [size, setSize] = useSize();
  const w = size?.w ?? 0;
  const lead = margin - BIND_W - 2;
  const rule = useMemo(() => (w > 0 ? nib(draw([[0, HEAD_H], [lead + w + 4, HEAD_H + 1.2]], { seed: 77, weight: 1.25, wander: 1.1, boil: 0 }), p.ink) : []), [w, lead, p]);
  return (
    <>
      <box id="sketchbook-head" absolute={{ left: LINE_ROOM, top: 0, right: 0 }} h={HEAD_H + RULE_ROOM} raise={3} fill={p.paper} clip={0} windowDrag noLook onSize={setSize}>
        {w > 0 ? <PaperPatch p={p} dark={t.dark} left={margin + LINE_ROOM} w={w} h={HEAD_H + RULE_ROOM} /> : null}
      </box>
      {w > 0 ? <vector absolute={{ left: -lead, top: 0 }} w={lead + w + LINE_ROOM} h={HEAD_H + RULE_ROOM} viewBox={[lead + w + LINE_ROOM, HEAD_H + RULE_ROOM]} raise={3} paths={rule} opacity={0.82} cache inert noLook enter="none" /> : null}
      <row id="sketchbook-tabs" role="toolbar" label={tr("app.looks.places")} absolute={{ left: narrow ? 50 : GUTTER, top: -FOLD }} raise={4} gap={bare ? 5 : 7} align="start">
        {places.map((place) => (
          <Tab key={place.id} place={place} p={p} bare={bare} />
        ))}
      </row>
    </>
  );
}
