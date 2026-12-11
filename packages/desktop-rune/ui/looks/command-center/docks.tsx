import { useEffect } from "react";
import { useFileViewer } from "@/features/workspace-display/file-viewer-store";
import { useI18n } from "@/shared/i18n";
import { useAppRows, useFileRows } from "../live";
import { useLookText } from "../seams";
import type { LookPlace } from "../types";
import { BULKHEAD, DECK, DECK_RULE, HEAD, SEAM, STRIP, useColumns } from "./grid";
import { Code, Gloss, Tag } from "./kit";
import { ops, useDisplayOpen, usePhase } from "./ops";
import { BAND, HazardBand } from "./overlay";
import { C, DISPLAY, MONO, pad } from "./palette";
import { useSent } from "./signals";
import { Display, Telemetry } from "./wall";
import { WORDS, type Words } from "./words";

/** The band under the header: the lower half of its double rule, and the telemetry strip when the window has no bay. */
export function TopDock() {
  const t = useLookText(WORDS);
  const { w, strip } = useColumns();
  const alert = usePhase() === "alert";
  return (
    <col id="ops-top" w="full" h={STRIP + SEAM + strip + (alert ? BAND : 0)} shrink={false} pt={STRIP} fill={C.black} instant>
      <box w="full" h={SEAM} shrink={false} border={alert ? "#66020A" : C.ruleHot} borderSides={[0, 0, 1, 0]} inert />
      {alert ? <HazardBand /> : null}
      {strip ? <Telemetry w={w} t={t} /> : null}
    </col>
  );
}

/**
 * The log's header, drawn from the start edge: the pane's number on a solid block, its name twice,
 * and the channel's sequence at the far end. It lies under the viewer, which opens over the log.
 */
export function StartDock() {
  const t = useLookText(WORDS);
  const { w, bay } = useColumns();
  const { isRTL } = useI18n();
  const sent = useSent();
  const phase = usePhase();
  const live = phase === "launch" || phase === "analysis";
  return (
    <col id="ops-start" w={0} h="full" shrink={false} instant>
      <row id="ops-log-head" absolute={isRTL ? { right: 0, top: 0 } : { left: 0, top: 0 }} w={Math.max(0, w - bay)} h={HEAD} pr={14} gap={10} align="center" fill="#060504" border={C.rule} borderSides={[0, 0, 1.5, 0]} inert>
        <box w={34} h="full" shrink={false} center fill={C.orange}>
          <text family={DISPLAY} size={18} lineHeight={20} color={C.black} nowrap>
            01
          </text>
        </box>
        <Tag size={16} color={C.orangeHot} tracking={2.2} truncate shrink minW={0}>
          {t.log}
        </Tag>
        <Gloss jp="通信記録" en="TRANSMISSION LOG" size={11.5} />
        <box grow={1} minW={0} />
        <Code size={11} color={live ? C.cyan : C.textWeak} tracking={0.9} shrink={false}>{`CH-01 // SEQ ${pad(sent, 4)}`}</Code>
      </row>
    </col>
  );
}

/** The display bay behind its bulkhead. */
export function EndDock() {
  const t = useLookText(WORDS);
  const { h, bay, strip } = useColumns();
  const { isRTL } = useI18n();
  const alert = usePhase() === "alert";
  const covered = Boolean(useFileViewer().fileId) && bay > 0;
  useEffect(() => {
    ops.covered = covered;
    return () => {
      ops.covered = false;
    };
  }, [covered]);
  if (!bay) return null;
  const tall = h - STRIP - SEAM - strip - DECK - DECK_RULE - (alert ? 2 * BAND : 0);
  const rule = (color: string, width: number) => <box w={width} h="full" shrink={false} fill={color} inert />;
  return (
    <row id="ops-end" raise={-1} w={bay} h="full" shrink={false} fill={C.black} clip={0} dir={isRTL ? "rtl" : "ltr"} instant>
      {rule(alert ? C.redDim : C.orange, 2)}
      {rule(C.black, 3)}
      {rule(alert ? "#5C050C" : C.ruleHot, 1)}
      <Display w={bay - BULKHEAD} h={tall} t={t} />
    </row>
  );
}

/** The display over the log, in a window too narrow to stand them side by side. */
function DisplaySheet({ t }: { t: Words }) {
  const { w, h, strip } = useColumns();
  const open = useDisplayOpen();
  if (!open || !strip) return null;
  const top = STRIP + SEAM + strip;
  const tall = h - top - DECK - DECK_RULE;
  return (
    <box id="ops-display-sheet" fixed absolute={{ left: 0, top }} w={w} h={tall} fill={C.black} clip={0} enter="none" exit="none" instant>
      <Display w={w} h={tall} t={t} />
    </box>
  );
}

const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

/** The function-key deck across the console's foot. The places' keys lie over its start; its end reads the directives sent and the date. */
export function FootBand() {
  const t = useLookText(WORDS);
  const { w } = useColumns();
  const sent = useSent();
  const alert = usePhase() === "alert";
  const day = new Date();
  const sep = (
    <Code size={11} color={C.ruleHot}>
      //
    </Code>
  );
  return (
    <>
      <DisplaySheet t={t} />
      <col id="ops-foot" w="full" h={DECK + DECK_RULE + (alert ? BAND : 0)} shrink={false} fill={C.black} inert>
        {alert ? <HazardBand /> : null}
        <box w="full" h={1} shrink={false} fill={alert ? "#5C050C" : C.rule} />
        <box w="full" h={2} shrink={false} />
        <box w="full" h={2} shrink={false} fill={alert ? C.redDim : C.orange} />
        <row w="full" grow={1} align="center" justify="end" gap={14} pr={14}>
          {w >= 900 ? (
            <>
              <Code size={11} color={C.textWeak} tracking={0.9}>{`${t.directive} ${pad(sent, 4)}`}</Code>
              {sep}
              <Code size={11} color={C.textWeak} tracking={0.9}>{`${day.getFullYear()}-${pad(day.getMonth() + 1, 2)}-${pad(day.getDate(), 2)} ${DAYS[day.getDay()]}`}</Code>
              {sep}
              <Code size={11} color={C.textWeak} tracking={0.9}>
                OPS-01
              </Code>
            </>
          ) : null}
        </row>
      </col>
    </>
  );
}

const KEY = 30;

/** The places as the console's function keys, along the deck's start. A key is solid while its panel is open. */
export function Keys({ places }: { places: LookPlace[] }) {
  const { w } = useColumns();
  const { isRTL } = useI18n();
  const files = useFileRows().length;
  const apps = useAppRows().length;
  const counts: Record<string, number> = { files, apps };
  const alert = usePhase() === "alert";
  const edge = alert ? C.redDim : C.key;
  const lit = alert ? C.red : C.orange;
  const even = w < 640;
  const inset = even ? 8 : 14;
  return (
    <row id="ops-keys" fixed absolute={even ? { left: inset, right: inset, bottom: (DECK - KEY) / 2 } : isRTL ? { right: inset, bottom: (DECK - KEY) / 2 } : { left: inset, bottom: (DECK - KEY) / 2 }} h={KEY} gap={even ? 6 : 8} raise={4}>
      {places.map((place, i) => {
        const on = place.open || place.active;
        const count = counts[place.id];
        const number = (
          <row px={even ? 6 : 8} align="center" shrink={false} fill={on ? C.black : "#291505"} inert>
            <text family={MONO} size={11} weight={700} lineHeight={14} color={C.amber} nowrap>
              {`F${i + 1}`}
            </text>
          </row>
        );
        const name = (
          <Tag size={14.5} color={on ? C.black : "#E8DFD1"} tracking={1.7} truncate={even} shrink={even} minW={even ? 0 : undefined} inert>
            {place.label.toLocaleUpperCase()}
          </Tag>
        );
        return even ? (
          <row key={place.id} {...place.button} h={KEY} grow={1} basis={0} minW={0} align="stretch" fill={on ? lit : C.well} hoverFill={on ? lit : C.orangeDeep} border={on ? lit : edge} borderWidth={1.5}>
            {number}
            <row px={6} grow={1} basis={0} minW={0} align="center" justify="center" inert>
              {name}
            </row>
          </row>
        ) : (
          <row key={place.id} {...place.button} h={KEY} align="stretch" shrink={false} fill={on ? lit : C.well} hoverFill={on ? lit : C.orangeDeep} border={on ? lit : edge} borderWidth={1.5}>
            {number}
            <row px={12} gap={7} align="center" shrink={false} border={on ? C.black : edge} borderSides={isRTL ? [0, 1.5, 0, 0] : [0, 0, 0, 1.5]} inert>
              {name}
              {count === undefined ? null : (
                <Code size={10} color={on ? "#3D1A00" : "#9C7A54"}>
                  {pad(count, 2)}
                </Code>
              )}
            </row>
          </row>
        );
      })}
    </row>
  );
}
