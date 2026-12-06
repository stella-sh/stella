import { useT } from "@/shared/i18n";
import { Icon, Icons, withStroke } from "../kit";
import { APP_TRACKING } from "../kit/compat";
import { derive, fontSize, hex, mixOklch, over, useTokens, type Gradient, type Tokens } from "../theme";

export type AssistantReplyPeekProps = { text: string; onJumpToBottom: () => void; onDismiss: () => void };
/** How much higher than its resting 6 pt the pill floats (points): over what sits above the composer. */
type PeekLift = { lift?: number };

/** Height of the peek pill; its ends are fully round, like the composer pill under it. */
const PEEK_H = 40;
const DISMISS_SIZE = 28;
const DISMISS_ICON = withStroke(Icons.stella.X, 2);

const peekSurface = (tokens: Tokens) =>
  derive(tokens, "assistant-reply-peek", (k) => {
    const backdrop = hex(k.c.background).slice(0, 7);
    const top = over(k.c.chatAssistantBubbleFillTop, backdrop);
    const bottom = over(k.c.chatAssistantBubbleFillBottom, backdrop);
    const gradient: Gradient | undefined = top === bottom ? undefined : { angle: 180, stops: [[0, top], [1, bottom]] };
    return {
      fill: top,
      gradient,
      shadows: [k.shadow.xsBorder[0]!, ...k.shadow.lg],
      dismissHover: mixOklch(k.c.foreground, k.dark ? 12 : 8, "transparent"),
    };
  });

/**
 * The reply that arrived while the chat is scrolled up, floating just above the composer: an opaque
 * pill in the assistant bubble's colour, so the chat scrolling under it never shows through.
 * Pressing the text jumps to the reply; the round × at the end dismisses it.
 */
export function AssistantReplyPeek({ text, onJumpToBottom, onDismiss, lift = 0 }: AssistantReplyPeekProps & PeekLift) {
  const t = useT();
  const tokens = useTokens();
  const surface = peekSurface(tokens);
  const r = PEEK_H / 2;
  return (
    <row
      absolute={{ left: 0, right: 0, bottom: 6 + lift }}
      raise={30}
      role="status"
      h={PEEK_H}
      align="center"
      pr={(PEEK_H - DISMISS_SIZE) / 2}
      radius={r}
      fill={surface.fill}
      gradient={surface.gradient}
      shadows={surface.shadows}
      noWindowDrag
      enter={{ opacity: 0, y: 4, dur: 0.16, bounce: 0 }}
    >
      <row
        role="button"
        label={t("app.chat.replyPeek.jumpToLatest")}
        focusable
        grow={1}
        minW={0}
        h="full"
        align="center"
        pl={16}
        pr={8}
        title={t("app.chat.replyPeek.jumpToLatest")}
        hoverGroup
        focusRing={{ color: tokens.c.ring, width: 2, offset: -2, radius: r }}
        onPress={onJumpToBottom}
      >
        <text size={fontSize.base} lineHeight={fontSize.base * 1.25} tracking={APP_TRACKING} color={tokens.c.chatAssistantBubbleText} shrink minW={0} nowrap truncate>
          {text}
        </text>
      </row>
      <box
        role="button"
        focusable
        label={t("app.chat.replyPeek.dismiss")}
        title={t("app.chat.replyPeek.dismiss")}
        shrink={false}
        w={DISMISS_SIZE}
        h={DISMISS_SIZE}
        center
        radius={DISMISS_SIZE / 2}
        hoverFill={surface.dismissHover}
        hoverGroup
        pressScale={0.92}
        focusRing={{ color: tokens.c.ring, width: 2, offset: 0, radius: DISMISS_SIZE / 2 }}
        onPress={onDismiss}
      >
        <box hoverColor={tokens.c.textStrong}>
          <Icon icon={DISMISS_ICON} size={14} color={tokens.c.textWeak} />
        </box>
      </box>
    </row>
  );
}
