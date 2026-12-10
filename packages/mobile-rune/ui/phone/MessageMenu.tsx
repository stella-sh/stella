import { useRef, useState, type ReactNode } from "react";
import type { BoxProps } from "rune-jsx/props";
import { toggleManualReadAloud, useManualReadAloudStatus } from "@/features/voice/services/read-aloud/manual-read-aloud";
import { useT } from "@/shared/i18n";
import { Icon } from "../../../desktop-rune/ui/kit";
import { alpha, layer, useTokens, radius } from "../../../desktop-rune/ui/theme";
import { rune } from "../../../desktop-rune/ui/chat/engine";
import type { HeldMessage } from "../../../desktop-rune/ui/chat/held-bubble";
import { glyph, type GlyphName } from "./icons";
import { selectableMarkdownText } from "../../../desktop-rune/ui/chat/selectable-markdown-text";
import { rt, useRn } from "./kit";
import { usePhoneInsets } from "./insets";
import { useWindowSize } from "./stage";
import { responseReport } from "./ReportResponseSheet";

// packages/mobile's MessageContextMenu: the held bubble lifts over the dimmed chat with its
// actions in a card under it; Select swaps the bubble for selectable text with a Reply pill.

export type MenuRect = { x: number; y: number; w: number; h: number };

const MENU_WIDTH = 250;
const MENU_ITEM_HEIGHT = 48;
const MENU_PADDING = 6;
const GAP = 8;
const EDGE = 12;
const MIN_BUBBLE_VIEWPORT = 80;
const BUBBLE_RADIUS = 18;
const EDGE_FADE = 28;
const OUTSIDE_ROOM = 72;
const REPLY_PILL_HEIGHT = 40;
const MIN_SELECT_HEIGHT = 120;
const HAIRLINE = 0.5;
const SCRIM = "#00000073";
export const MESSAGE_PRESS_SCALE = 0.96;

/** Animated.spring({ stiffness: 380, damping: 28, mass: 0.8 }) as a period and bounce. */
const OPEN = { dur: (2 * Math.PI) / Math.sqrt(380 / 0.8), bounce: 1 - 28 / (2 * Math.sqrt(380 * 0.8)) };
/** Animated.timing over 160 ms, as a spring that lands within it. */
const CLOSE = { dur: 0.2, bounce: 0 };
const CLOSE_MS = 170;
const SELECT = { dur: 0.2, bounce: 0 };

const ITEM_LABEL = rt(17, 400, -0.3);
const REPLY_LABEL = rt(15, 500, -0.2);
const SELECT_TEXT = {
  assistant: { ...rt(17, 400, 0, 24), pt: 9, pb: 10 },
  // packages/mobile tracks this 0.51 like its bubble; the phone's user bubble draws untracked, and Select must wrap as the bubble did.
  user: { ...rt(17, 400, 0, 17 * 1.52), pt: 6, pb: 6 },
} as const;

/** `afterClose`: run only once the menu has faded out, for actions that open a layer of their own (a sheet). */
type Action = { id: string; label: string; icon: GlyphName; run: () => void; selects?: boolean; afterClose?: boolean; destructive?: boolean };

const REACTION_ROW_H = 52;

const post = (m: Record<string, unknown>) => __native.post(JSON.stringify(m));
export const tapMedium = () => post({ cmd: "haptic", kind: "medium" });
const tapLight = () => post({ cmd: "haptic", kind: "light" });

function useActions(message: HeldMessage): Action[] {
  const t = useT();
  const speaking = useManualReadAloudStatus(message.messageKey);
  const text = message.text.trim();
  const actions: Action[] = [];
  if (message.people) return message.people.actions.map((a) => ({ id: a.id, label: a.label, icon: a.icon as GlyphName, afterClose: a.afterClose, destructive: a.destructive, selects: a.id === "select", run: () => (tapLight(), a.run()) }));
  if (message.onReply) {
    const reply = message.onReply;
    actions.push({ id: "reply", label: "Reply", icon: "reply", run: () => (tapLight(), reply(text)) });
  }
  actions.push(
    {
      id: "copy",
      label: "Copy",
      icon: "copy",
      run: () => {
        tapLight();
        void rune()
          .clipboard.writeText(text)
          .then(() => post({ cmd: "haptic", kind: "success" }))
          .catch(() => undefined);
      },
    },
    { id: "select", label: "Select", icon: "crop", selects: true, run: tapLight },
    { id: "share", label: "Share", icon: "share", run: () => (tapLight(), post({ cmd: "share", text })) },
  );
  if (message.role === "assistant" && message.readAloud) {
    const idle = speaking === "idle";
    actions.push({
      id: "speak",
      label: idle ? "Speak aloud" : "Stop speaking",
      icon: idle ? "speaker-wave" : "stop",
      run: () => (tapLight(), void toggleManualReadAloud(message.messageKey, message.text)),
    });
  }
  if (message.role === "assistant" && message.report) {
    const { conversationId, messageId } = message.report;
    actions.push({
      id: "report",
      label: t("mobile.reportResponse.action"),
      icon: "flag",
      afterClose: true,
      run: () => responseReport.open({ conversationId, messageId, text: message.text }),
    });
  }
  return actions;
}

/** The bubble's own look (its fill, gradient, corners and padding), without its place in the row. */
const bubbleLook = (b: BoxProps): BoxProps => ({ fill: b.fill, gradient: b.gradient, radius: b.radius, py: b.py, px: b.px });

export function MessageMenu({ rect, message, bubble, children, onClose }: { rect: MenuRect; message: HeldMessage; bubble: BoxProps; children: ReactNode; onClose: () => void }) {
  const t = useTokens();
  const c = useRn();
  const insets = usePhoneInsets();
  const screen = useWindowSize();
  const actions = useActions(message);
  const [closing, setClosing] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selectH, setSelectH] = useState<number | null>(null);
  const selection = useRef({ start: 0, end: 0 });
  const side = message.role === "user" ? "right" : "left";
  const id = `message-menu-${message.messageKey}`;

  const close = (after?: () => void, afterClose = false) => {
    if (closing) return;
    setClosing(true);
    if (!afterClose) after?.();
    setTimeout(() => {
      onClose();
      if (afterClose) after?.();
    }, CLOSE_MS);
  };

  const top = insets.top + EDGE;
  const bottom = screen.h - Math.max(insets.bottom, EDGE) - EDGE;
  const reactions = message.people?.reactions ?? [];
  const emotes = reactions.length ? (message.people?.emotes ?? []) : [];
  const menuHeight = MENU_PADDING * 2 + actions.length * MENU_ITEM_HEIGHT + (reactions.length ? REACTION_ROW_H : 0) + (emotes.length ? REACTION_ROW_H : 0);
  const room = Math.max(MIN_BUBBLE_VIEWPORT, bottom - top - menuHeight - GAP);
  const viewportHeight = Math.min(rect.h, room);
  const scrolls = rect.h > viewportHeight;
  const bubbleTop = Math.max(top, Math.min(rect.y, bottom - menuHeight - GAP - viewportHeight));
  const initialOffset = scrolls ? Math.min(Math.max(0, bubbleTop - rect.y), rect.h - viewportHeight) : 0;
  const startShift = rect.y + initialOffset - bubbleTop;
  const alignLeft = (width: number) =>
    side === "left" ? Math.max(EDGE, Math.min(rect.x, screen.w - width - EDGE)) : Math.max(EDGE, Math.min(rect.x + rect.w, screen.w - EDGE) - width);

  const canReply = __native.env.platform === "ios" && message.onReply !== null;
  const replyRoom = canReply ? REPLY_PILL_HEIGHT + GAP : 0;
  const selectMaxHeight = Math.max(MIN_SELECT_HEIGHT, bottom - top - replyRoom - OUTSIDE_ROOM);
  const selectHeight = Math.min(selectH ?? viewportHeight, selectMaxHeight);
  const selectTop = Math.max(top, Math.min(bubbleTop, bottom - replyRoom - selectHeight));

  // The lifted copy gets a point of slack on its far side, so its text never wraps a word early.
  const bubbleWidth = Math.ceil(rect.w) + 1;
  const bubbleLeft = side === "left" ? rect.x : rect.x + rect.w - bubbleWidth;
  const look = bubbleLook(bubble);
  // A person's words are plain text (never Stella's Markdown), whichever side they sit on.
  const plain = !selecting ? "" : message.role === "assistant" && !message.people ? selectableMarkdownText(message.shown) : message.shown.trim();

  const placedScroll = useRef(false);
  // The viewport can only take its offset once its content is laid out.
  const placeScroll = () => {
    if (placedScroll.current) return;
    placedScroll.current = true;
    void rune().scroll.to(`${id}-scroll`, initialOffset, { animate: false }).catch((error: unknown) => console.warn("[message-menu] scroll", error));
  };

  const replyWithSelection = () => {
    if (!message.onReply) return;
    const { start, end } = selection.current;
    const picked = plain.slice(Math.min(start, end), Math.max(start, end));
    const reply = message.onReply;
    close(() => reply(picked.trim() ? picked : plain));
  };

  const shown = closing ? 0 : 1;
  const motion = closing ? CLOSE : OPEN;
  const tone = message.role === "user" ? SELECT_TEXT.user : SELECT_TEXT.assistant;
  const tint = message.role === "user" ? t.c.chatUserBubbleText : c.accent;

  return (
    <col id={id} fixed inset={0} raise={layer.menu} modal={{ clickOutside: false }} onDismiss={() => close()} role="dialog" label={selecting ? "Text selection" : "Message actions"}>
      <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={SCRIM} opacity={shown} enter={{ opacity: 0, ...OPEN }} motion={motion} role="button" label={selecting ? "Stop selecting text" : "Dismiss menu"} onPress={() => close()} />
      <col
        id={`${id}-bubble`}
        absolute={{ left: bubbleLeft, top: selecting ? selectTop : bubbleTop }}
        w={bubbleWidth}
        h={selecting ? selectHeight : viewportHeight}
        origin={side === "left" ? [0, 1] : [1, 1]}
        y={closing ? startShift : 0}
        scale={closing && !scrolls && !selecting ? MESSAGE_PRESS_SCALE : 1}
        opacity={closing && selecting ? 0 : 1}
        enter={scrolls ? { y: startShift, ...OPEN } : { y: startShift, scale: MESSAGE_PRESS_SCALE, ...OPEN }}
        motion={selecting && !closing ? SELECT : motion}
        onPress={scrolls || selecting ? undefined : () => close()}
      >
        {selecting ? (
          <col {...look} py={0} px={0} w="full" h="full" clip={BUBBLE_RADIUS}>
            {/* The engine sizes a multiline field taller than its text; packages/mobile sizes this by the text's own height. */}
            <col absolute={{ left: 0, top: 0, right: 0 }} px={14} pt={tone.pt} pb={tone.pb} opacity={0} inert onSize={(s) => setSelectH(Math.ceil(s.h))}>
              <text size={tone.size} weight={tone.weight} lineHeight={tone.lineHeight} tracking={tone.tracking}>
                {plain}
              </text>
            </col>
            <input
              id={`${id}-select`}
              value={plain}
              multiline
              readOnly
              w="full"
              h="full"
              px={14}
              pt={tone.pt}
              pb={tone.pb}
              size={tone.size}
              weight={tone.weight}
              lineHeight={tone.lineHeight}
              tracking={tone.tracking}
              color={message.role === "user" ? t.c.chatUserBubbleText : t.c.chatAssistantBubbleText}
              caretColor={tint}
              selectionColor={alpha(tint, 0.32)}
              label="Message text, selectable"
              onSelection={(s) => {
                selection.current = s;
              }}
            />
          </col>
        ) : scrolls ? (
          <col id={`${id}-scroll`} {...look} py={0} px={0} w="full" h="full" clip={BUBBLE_RADIUS} scrollY scrollFade={{ top: { size: EDGE_FADE, linear: true }, bottom: { size: EDGE_FADE, linear: true } }}>
            {/* A press handler outside the viewport would take the drag from it (a touch scrolls the viewports around what it presses). */}
            <col w="full" py={look.py} px={look.px} onSize={placeScroll} onPress={() => close()}>
              <col w="full" inert>
                {children}
              </col>
            </col>
          </col>
        ) : (
          <col {...look} w="full" h="full" inert>
            {children}
          </col>
        )}
      </col>
      {selecting && canReply ? (
        <row
          role="button"
          label="Reply with selected text"
          absolute={side === "left" ? { left: alignLeft(0), top: selectTop + selectHeight + GAP } : { right: screen.w - alignLeft(0), top: selectTop + selectHeight + GAP }}
          h={REPLY_PILL_HEIGHT}
          px={16}
          gap={8}
          align="center"
          radius={REPLY_PILL_HEIGHT / 2}
          fill={c.surface}
          border={c.border}
          borderWidth={HAIRLINE}
          clip={REPLY_PILL_HEIGHT / 2}
          pressFill={alpha(c.text, 0.08)}
          opacity={shown}
          enter={{ opacity: 0, ...SELECT }}
          motion={motion}
          onPress={replyWithSelection}
        >
          <Icon icon={glyph("reply")} size={18} color={c.text} />
          <text {...REPLY_LABEL} color={c.text}>
            Reply
          </text>
        </row>
      ) : null}
      <col
        id={`${id}-actions`}
        role="menu"
        absolute={{ left: alignLeft(MENU_WIDTH), top: bubbleTop + viewportHeight + GAP }}
        w={MENU_WIDTH}
        h={menuHeight}
        py={MENU_PADDING - HAIRLINE}
        radius={radius["4xl"]}
        clip={radius["4xl"]}
        fill={c.surface}
        border={c.border}
        borderWidth={HAIRLINE}
        origin={side === "left" ? [0, 0] : [1, 0]}
        opacity={closing || selecting ? 0 : 1}
        scale={closing ? 0.5 : 1}
        enter={{ opacity: 0, scale: 0.5, ...OPEN }}
        motion={selecting && !closing ? { dur: 0.14, bounce: 0 } : motion}
        inert={selecting}
      >
        {emotes.length ? (
          <row id={`${id}-emotes`} h={REACTION_ROW_H} px={10} gap={6} align="center" scrollX borderSides={[0, 0, HAIRLINE, 0]} border={c.border}>
            {emotes.map((e) => (
              <box key={e.code} id={`${id}-react-${e.code}`} role="menuitem" label={e.code} w={36} h={36} center shrink={false} radius={radius.full} pressFill={alpha(c.text, 0.08)} pressScale={0.9} onPress={() => close(() => message.people?.react(e.code))}>
                <image src={e.url} w={28} h={28} fit="contain" />
              </box>
            ))}
          </row>
        ) : null}
        {reactions.length ? (
          <row id={`${id}-reactions`} h={REACTION_ROW_H} px={10} align="center" justify="between" borderSides={[0, 0, HAIRLINE, 0]} border={c.border}>
            {reactions.map((emoji) => (
              <box key={emoji} id={`${id}-react-${emoji}`} role="menuitem" label={emoji} w={36} h={36} center radius={radius.full} pressFill={alpha(c.text, 0.08)} pressScale={0.9} onPress={() => close(() => message.people?.react(emoji))}>
                <text size={24} lineHeight={28}>
                  {emoji}
                </text>
              </box>
            ))}
          </row>
        ) : null}
        {actions.map((action) => (
          <row
            key={action.id}
            id={`${id}-${action.id}`}
            role="menuitem"
            label={action.label}
            h={MENU_ITEM_HEIGHT}
            px={20}
            gap={14}
            align="center"
            pressFill={alpha(c.text, 0.08)}
            onPress={() => {
              if (action.selects) {
                action.run();
                setSelecting(true);
              } else {
                if (action.afterClose) tapLight();
                close(action.run, action.afterClose);
              }
            }}
          >
            <box w={24} center>
              <Icon icon={glyph(action.icon)} size={21} color={action.destructive ? c.danger : c.text} />
            </box>
            <text {...ITEM_LABEL} color={action.destructive ? c.danger : c.text} grow={1} maxLines={1}>
              {action.label}
            </text>
          </row>
        ))}
      </col>
    </col>
  );
}
