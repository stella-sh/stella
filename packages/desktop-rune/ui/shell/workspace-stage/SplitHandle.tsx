import { useLayoutEffect } from "react";
import { useT } from "@/shared/i18n";
import { mixOklch, useTokens, derive } from "../../theme";
import { toggleFromEmptySpace } from "../dock/empty-space";
import { minimizedTray } from "../dock/minimized-tray-store";
import { SPLIT_REACH, splitDrag, useSplit } from "./side-split";

const ZONE_W = SPLIT_REACH * 2;
/** The line stands just inside the pane's half. */
const LINE_AT = SPLIT_REACH + 1;
const LINE_W = 2;
const GRIP_W = 4;
const GRIP_H = 44;
const KEY_STEP = 32;

/** The edge between the chat and what is open beside it: a line under the pointer, dragged to share out the window or to push the pane away. */
export function SplitHandle({ windowW, edge, top, height }: { windowW: number; edge: number; top: number; height: number }) {
  const t = useT();
  const tk = useTokens();
  const l = derive(tk, "split-handle", (k) => ({
    line: mixOklch(k.c.foreground, 22, "transparent"),
    grip: mixOklch(k.c.foreground, 55, k.c.background),
    gripHeld: mixOklch(k.c.foreground, 85, k.c.background),
  }));
  const { dragging, loose } = useSplit();
  useLayoutEffect(() => () => splitDrag.drop(), []);

  // Put away, not closed for good: a right-click on empty space brings it back.
  const close = () => void minimizedTray.minimizeActive();
  const shown: [number, number] = dragging || loose ? [1, 1] : [0, 1];
  // Come free, the line that held the two sides together goes; only the grip stays with the hand.
  const line: [number, number] = loose ? [0, 0] : shown;
  return (
    <>
      {/* Held, the whole stage is the handle's: nothing under the pointer lights up and the cursor stays. */}
      {dragging ? <box enter="none" exit="none" absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} cursor="ewResize" /> : null}
      <box
        id="split-handle"
        role="separator"
        label={t("shell.display.viewer.resizePanel")}
        focusable
        absolute={{ left: edge - LINE_AT, top }}
        w={ZONE_W}
        h={height}
        cursor="ewResize"
        hoverGroup
        noWindowDrag
        instant
        enter="none"
        exit="none"
        keys={["ArrowLeft", "ArrowRight"]}
        onKey={(k) => splitDrag.nudge(windowW, k.key === "ArrowLeft" ? -KEY_STEP : KEY_STEP)}
        focusRing={{ width: 2, offset: -2, color: tk.c.ring, radius: SPLIT_REACH / 2 }}
        onContextMenu={toggleFromEmptySpace}
        onDoublePress={() => splitDrag.reset(windowW)}
        onDrag={(d) => {
          if (d.phase === "start") return splitDrag.start(windowW);
          if (d.phase === "move") return splitDrag.move(d.dx);
          splitDrag.end(close);
        }}
      >
        <box inert absolute={{ left: LINE_AT - LINE_W / 2, top: 14, bottom: 14 }} w={LINE_W} radius={LINE_W / 2} fill={l.line} hoverOpacity={line} motion={{ dur: 0.16 }} />
        <box inert absolute={{ left: LINE_AT - GRIP_W / 2, top: Math.round((height - GRIP_H) / 2) }} w={GRIP_W} h={GRIP_H} radius={GRIP_W / 2} fill={dragging ? l.gripHeld : l.grip} hoverOpacity={shown} motion={{ dur: 0.16 }} />
      </box>
    </>
  );
}