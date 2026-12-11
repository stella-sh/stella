import { memo } from "react";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";
import { Icons } from "../kit";
import { derive, fontSize, mixOklch, radius, useTokens } from "../theme";

// A reply's ```next block (contracts/inline-views.ts): the one next step the orchestrator offers at
// the end of a welcome chat's first answers, as a button on the latest reply that sends it.
// (The 1.1.7 OTA line's port of 186dcbabef, without its anonymous counts.)

function useNextStepLook() {
  const t = useTokens();
  return derive(t, "next-step", (k) => ({
    fill: mixOklch(k.c.primary, k.dark ? 14 : 9, "transparent"),
    hover: mixOklch(k.c.primary, k.dark ? 22 : 15, "transparent"),
    border: mixOklch(k.c.primary, k.dark ? 40 : 30, "transparent"),
  }));
}

export const NextStepButton = memo(function NextStepButton({ text }: { text: string }) {
  const tokens = useTokens();
  const look = useNextStepLook();
  return (
    <row
      id="reply-next-step"
      role="button"
      focusable
      label={text}
      w="full"
      maxW={480}
      align="center"
      gap={10}
      px={12}
      py={9}
      mt={2}
      radius={radius.lg}
      fill={look.fill}
      border={look.border}
      hoverFill={look.hover}
      focusFill={look.hover}
      cursor="pointer"
      pressScale={0.98}
      enter={{ opacity: 0, y: 4, dur: 0.24, bounce: 0 }}
      onPress={() => window.dispatchEvent(new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, { detail: { text } }))}
    >
      <text grow={1} minW={0} size={fontSize.base} lineHeight={18} color={tokens.c.textStrong}>
        {text}
      </text>
      <icon svg={Icons.stella.ArrowUp.body} name={Icons.stella.ArrowUp.name} view={Icons.stella.ArrowUp.view} size={15} color={tokens.c.primary} />
    </row>
  );
});