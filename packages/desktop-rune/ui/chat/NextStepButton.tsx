import { memo, useEffect } from "react";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import { uiState } from "@/platform/ui-state";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "@/shared/lib/stella-send-message";
import { Icons } from "../kit";
import { derive, fontSize, mixOklch, radius, useTokens } from "../theme";

const SHOWN_KEY = "stella:next-steps-shown";
const SHOWN_MAX = 20;

const noteShown = (step: string): void => {
  let shown: string[] = [];
  try {
    const parsed: unknown = JSON.parse(uiState.getItem(SHOWN_KEY) ?? "[]");
    if (Array.isArray(parsed)) shown = parsed.filter((key): key is string => typeof key === "string");
  } catch {
    shown = [];
  }
  if (shown.includes(step)) return;
  uiState.setItem(SHOWN_KEY, JSON.stringify([...shown, step].slice(-SHOWN_MAX)));
  recordAnonymousCount({ type: "next_step", action: "shown" });
};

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
  useEffect(() => noteShown(text), [text]);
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
      onPress={() =>
        window.dispatchEvent(new CustomEvent<StellaSendMessageDetail>(STELLA_SEND_MESSAGE_EVENT, { detail: { text, nextStep: true } }))
      }
    >
      <text grow={1} minW={0} size={fontSize.base} lineHeight={18} color={tokens.c.textStrong}>
        {text}
      </text>
      <icon svg={Icons.stella.ArrowUp.body} name={Icons.stella.ArrowUp.name} view={Icons.stella.ArrowUp.view} size={15} color={tokens.c.primary} />
    </row>
  );
});
