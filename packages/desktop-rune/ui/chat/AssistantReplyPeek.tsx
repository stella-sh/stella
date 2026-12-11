import { useT } from "@/shared/i18n";
import { Icon, Icons, withStroke } from "../kit";
import { chromeGlass, GlassSheen } from "../shell/glass";
import { APP_TRACKING, derive, fontSize, mixOklch, useTokens } from "../theme";

export type AssistantReplyPeekProps = { text: string; onJumpToBottom: () => void; onDismiss: () => void };

/** Height of the peek pill; its ends are fully round, like the composer pill under it. */
const PEEK_H = 40;
const DISMISS_SIZE = 28;
const DISMISS_ICON = withStroke(Icons.stella.X, 2);

/**
 * The reply that arrived while the chat is scrolled up, floating just above the composer: a Liquid
 * Glass pill in the composer's own material (dark glass stays dark-tinted over bright content; an
 * opaque pill of the same tint under Reduce Transparency). Pressing the text jumps to the reply;
 * the round × at the end dismisses it.
 */
export function AssistantReplyPeek({ text, onJumpToBottom, onDismiss }: AssistantReplyPeekProps) {
  const t = useT();
  const tokens = useTokens();
  const m = chromeGlass(tokens).composer;
  const dismissHover = derive(tokens, "assistant-reply-peek:dismiss-hover", (k) => mixOklch(k.c.foreground, k.dark ? 12 : 8, "transparent"));
  const r = PEEK_H / 2;
  return (
    <row
      absolute={{ left: 0, right: 0, bottom: 6 }}
      raise={30}
      role="status"
      h={PEEK_H}
      align="center"
      pr={(PEEK_H - DISMISS_SIZE) / 2}
      radius={r}
      fx={m.fx}
      fill={m.fill}
      border={m.border}
      shadows={m.shadows}
      noWindowDrag
      enter={{ opacity: 0, y: 4, dur: 0.16, bounce: 0 }}
    >
      <GlassSheen radius={r} />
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
        <text size={fontSize.base} lineHeight={fontSize.base * 1.25} tracking={APP_TRACKING} color={tokens.c.textBase} hoverColor={tokens.c.textStrong} shrink minW={0} nowrap truncate>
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
        hoverFill={dismissHover}
        hoverGroup
        pressScale={0.92}
        focusRing={{ color: tokens.c.ring, width: 2, offset: 0, radius: DISMISS_SIZE / 2 }}
        onPress={onDismiss}
      >
        <box hoverColor={tokens.c.textStrong}>
          <Icon icon={DISMISS_ICON} size={14} color={tokens.c.textMuted} />
        </box>
      </box>
    </row>
  );
}
