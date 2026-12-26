// The phone's stand-in for desktop-rune/ui/chat/held-bubble.tsx: packages/mobile's press and hold
// on a message (MessageRow's MessageLongPress). Held 180 ms, the bubble sinks to 0.96 over the
// next 240 ms; the long press (420 ms, its minDuration) then opens the menu over it with a medium tap.
import { useState, type ReactNode } from "react";
import type { BoxProps } from "rune-jsx/props";
import { rune } from "../../../../../desktop-rune/ui/chat/engine";
import type { HeldMessage } from "../../../../../desktop-rune/ui/chat/held-bubble";
import { MESSAGE_PRESS_SCALE, MessageMenu, tapMedium, type MenuRect } from "../../../../ui/phone/MessageMenu";

export type { HeldMessage };

const PRESS_MOTION = {
  down: { delay: 0.18, dur: 0.24, ease: [0.25, 0.46, 0.45, 0.94] as [number, number, number, number] },
  // Rune seeds a quick tap's release at the fully pressed scale, even during the
  // delay. Return to rest on that same frame; the hold and its menu animate separately.
  up: { dur: 0, ease: [0, 0, 1, 1] as [number, number, number, number] },
};
const MESSAGE_HOLD_SECS = 0.42;
const NOTHING = () => {};

type Rect4 = [number, number, number, number];
type ElementRect = { key: string | null; rect: Rect4; target?: Rect4 };

export function HeldBubble({ message, bubble, children }: { message: HeldMessage; bubble: BoxProps; children: (lifted: boolean) => ReactNode }) {
  const [rect, setRect] = useState<MenuRect | null>(null);
  const id = `held-${message.messageKey}`;
  const open = () => {
    if (!message.text.trim() || rect) return;
    void (rune().control.elements(undefined, id) as Promise<ElementRect[]>).then((found) => {
      const el = found.find((e) => e.key === id || Boolean(e.key?.endsWith(`:${id}`)));
      if (!el?.target) return;
      // `target` is the unscrolled layout box; the pressed bubble shrinks about its centre, so the
      // drawn rect's centre places that box where it rests on screen.
      const [x, y, w, h] = el.rect;
      const [, , tw, th] = el.target;
      tapMedium();
      setRect({ x: x + w / 2 - tw / 2, y: y + h / 2 - th / 2, w: tw, h: th });
    });
  };
  return (
    <>
      <col id={id} role="article" {...bubble} opacity={rect ? 0 : (bubble.opacity ?? 1)} pressScale={MESSAGE_PRESS_SCALE} pressMotion={PRESS_MOTION} holdAfter={MESSAGE_HOLD_SECS} onPress={NOTHING} onContextMenu={open}>
        {children(false)}
      </col>
      {rect ? (
        <MessageMenu rect={rect} message={message} bubble={bubble} onClose={() => setRect(null)}>
          {children(true)}
        </MessageMenu>
      ) : null}
    </>
  );
}
