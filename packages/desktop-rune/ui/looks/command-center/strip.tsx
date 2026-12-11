import { useRef, useState } from "react";
import { getPlatform } from "@/platform/desktop/platform";
import { useLookText } from "../seams";
import type { TopBarParts } from "../types";
import { STRIP, useColumns } from "./grid";
import { Figures, Gloss, Hazard, figure, latin, useFrame, type El } from "./kit";
import { usePhase } from "./ops";
import { C, DISPLAY, pad } from "./palette";
import { WORDS } from "./words";

const PLATE = 34;

const timeOfDay = () => {
  const day = new Date();
  return `${pad(day.getHours(), 2)}:${pad(day.getMinutes(), 2)}:${pad(day.getSeconds(), 2)}`;
};

/** The time of day, in gold figures. */
function DayClock({ size, tone }: { size: number; tone: string }) {
  const cells = useRef<El[]>([]);
  const [start] = useState(timeOfDay);
  const shown = useRef(start);
  useFrame(() => {
    const text = timeOfDay();
    if (text !== shown.current) shown.current = figure(cells, shown.current, text);
  });
  return <Figures id="ops-day-clock" cells={cells} sample="00:00:00" start={start} size={size} color={tone} />;
}

const STATE = {
  rest: [C.green, "待機", "STANDBY"],
  launch: [C.orange, "送信", "TRANSMIT"],
  analysis: [C.orange, "解析中", "ANALYSIS"],
  clear: [C.green, "完了", "ALL CLEAR"],
  alert: [C.red, "緊急", "EMERGENCY"],
} as const;

/** The console's condition on a solid plate, said twice; hazard caps stand at its ends while a reply is in hand or an alert is up. */
function Condition({ compact }: { compact: boolean }) {
  const t = useLookText(WORDS);
  const phase = usePhase();
  const word = phase === "alert" ? t.alert : phase === "analysis" ? t.analysis : phase === "launch" ? t.transmit : phase === "clear" ? t.allClear : t.standby;
  const [tone, jp, en] = STATE[phase];
  const capped = phase === "launch" || phase === "analysis" || phase === "alert";
  const plain = latin(word);
  return (
    <row id="ops-condition" key={phase} h={PLATE} gap={6} shrink={false} inert>
      {capped && !compact ? <Hazard w={26} h={PLATE} tone={tone} /> : null}
      <row h={PLATE} fill={tone} align="stretch">
        <row px={compact ? 8 : 12} align="center">
          <text family={plain ? DISPLAY : undefined} weight={plain ? undefined : 800} size={plain ? (compact ? 18 : 22) : 15} lineHeight={24} tracking={plain ? 1.8 : 0} color={C.black} nowrap>
            {word}
          </text>
        </row>
        {compact ? null : (
          <row px={10} align="center" border={C.black} borderSides={[0, 0, 0, 2]}>
            <Gloss jp={jp} en={en} size={14} color={C.black} />
          </row>
        )}
      </row>
      {capped && !compact ? <Hazard w={26} h={PLATE} tone={tone} /> : null}
    </row>
  );
}

/**
 * The top bar as the console's command header: the brand plate with Stella's own key in it, the
 * condition, then the app's controls as keys and the clock, over a double rule.
 */
export function StatusStrip({ controls }: TopBarParts) {
  const { w } = useColumns();
  const mac = getPlatform() === "darwin";
  const alert = usePhase() === "alert";
  const tone = alert ? C.redDim : C.orange;
  const roomy = w >= 720;
  return (
    <row id="ops-strip" w="full" h={STRIP} px={14} gap={12} align="center" fill={C.black} border={tone} borderSides={[0, 0, 2, 0]} windowDrag>
      {mac ? controls.window : null}
      <row id="ops-brand" h={PLATE} pad={2} shrink={false} border={tone} borderWidth={2} align="stretch">
        {w >= 600 ? (
          <row px={10} align="center" fill={tone} inert>
            <text family={DISPLAY} size={22} lineHeight={24} tracking={1.8} color={C.black} nowrap>
              STELLA
            </text>
          </row>
        ) : null}
        <row id="ops-stella-key" h={PLATE - 4} minW={PLATE} shrink={false} center fill="#080605">
          {controls.stella}
        </row>
      </row>
      <Condition compact={!roomy} />
      <box grow={1} minW={0} h="full" windowDrag />
      <row id="ops-strip-keys" h={32} gap={roomy ? 8 : 4} align="center" shrink={false}>
        {controls.update}
        {controls.notifications}
        {controls.schedule}
        {controls.models}
        {controls.account}
        {controls.settings}
      </row>
      {w >= 860 ? (
        <row h={30} pl={12} align="center" shrink={false} border={alert ? "#6B0E14" : "#4A2404"} borderSides={[0, 0, 0, 2]} inert>
          <DayClock key={alert ? "alert" : "rest"} size={30} tone={alert ? C.red : C.amber} />
        </row>
      ) : null}
      {mac ? null : controls.window}
    </row>
  );
}
