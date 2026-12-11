import { useState, type ReactNode } from "react";
import { useT } from "@/shared/i18n";
import { useAppSourceState } from "@/features/app-source/app-source-store";
import { Button, Icon, Icons, withStroke } from "../../kit";
import { derive, mixOklch, radius, useTokens, fontSize } from "../../theme";

export type UpdateCardTone = "update" | "done" | "attention";

export type UpdateCardAction = { label: string; primary?: boolean; onClick: () => void };

const CHECK = { name: "app-update/check", view: 24, body: '<path d="M20 6 9 17l-5-5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>' };

type SwapVariant = "text" | "icon";

const SWAP_MOTION: Record<SwapVariant, { enter: object; exit: object }> = {
  text: { enter: { opacity: 0, y: 6, blur: 3, dur: 0.38, bounce: 0 }, exit: { opacity: 0, y: -6, blur: 3, dur: 0.2, bounce: 0 } },
  icon: { enter: { opacity: 0, scale: 0.5, blur: 3, dur: 0.42, bounce: 0.35 }, exit: { opacity: 0, scale: 0.5, blur: 3, dur: 0.16, bounce: 0 } },
};

function Swap({ value, variant, appear = false, children }: { value: string; variant: SwapVariant; appear?: boolean; children: ReactNode }) {
  const [first] = useState(value);
  const entering = appear || value !== first;
  const motion = SWAP_MOTION[variant];
  return (
    <box key={value} minW={0} maxW="full" enter={entering ? motion.enter : undefined} exit={motion.exit}>
      {children}
    </box>
  );
}

export const UpdateCard = ({
  tone,
  title,
  detail,
  action,
  busy = false,
  disabled = false,
  placement = "message",
  mt = 0,
}: {
  tone: UpdateCardTone;
  title: string;
  detail?: string;
  action: UpdateCardAction | null;
  busy?: boolean;
  disabled?: boolean;
  placement?: "message" | "composer";
  /** Space above it in a message, past the message's own gap between its parts. */
  mt?: number;
}) => {
  const t = useT();
  const tokens = useTokens();
  const state = useAppSourceState();
  const shownDetail = !busy ? detail : state?.heldForRecording === true ? t("shell.appSource.afterRecording") : state?.heldForReply === true ? t("shell.appSource.afterReply") : detail;
  const look = derive(tokens, "app-update-card", (k) => ({
    update: { fill: mixOklch(k.c.primary, 13, "transparent"), color: k.c.primary },
    done: { fill: mixOklch(k.c.success, 15, "transparent"), color: k.c.success },
    attention: { fill: mixOklch(k.c.foreground, 6, "transparent"), color: k.c.textWeak },
  }));
  const icon = look[tone];
  const composer = placement === "composer";
  return (
    <row
      align="center"
      gap={12}
      w="full"
      maxW={composer ? 800 : 420}
      mt={composer ? 0 : mt}
      mb={composer ? 10 : 0}
      selfAlign={composer ? "center" : "start"}
      pt={11 + 1}
      pr={11 + 1}
      pb={11 + 1}
      pl={12 + 1}
      radius={composer ? radius["2xl"] : radius["3xl"]}
      border={composer ? tokens.c.border : undefined}
      fill={composer ? tokens.c.surfaceInset : tokens.c.chatAssistantBubbleFillTop}
      gradient={composer ? undefined : tokens.gradient.assistantBubble}
      enter={composer ? undefined : { opacity: 0, y: 6, dur: 0.22, bounce: 0 }}
    >
      <box shrink={false} w={32} h={32} center radius={radius.md} fill={icon.fill} motion={{ dur: 0.32, bounce: 0 }}>
        <Swap value={tone} variant="icon">
          <Icon icon={tone === "done" ? CHECK : withStroke(tone === "update" ? Icons.stella.RefreshCw : Icons.stella.AlertCircle, 2)} size={16} color={icon.color} />
        </Swap>
      </box>
      <col grow={1} minW={0}>
        <text size={fontSize.md} weight={600} lineHeight={18.2} color={tokens.c.textStrong} title={title} nowrap truncate>
          {title}
        </text>
        {shownDetail === undefined ? null : (
          <box mt={1}>
            <Swap value={shownDetail} variant="text">
              <text size={fontSize.sm} lineHeight={16.875} color={tokens.c.textWeak}>
                {shownDetail}
              </text>
            </Swap>
          </box>
        )}
      </col>
      {action ? (
        <Button variant={action.primary ? "primary" : "secondary"} busy={busy} disabled={disabled} onPress={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </row>
  );
};
