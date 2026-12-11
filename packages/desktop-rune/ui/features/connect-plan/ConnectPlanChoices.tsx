import { useConnectPlanChoices } from "@/features/chat/connect-plan/use-connect-plan-choices";
import type { ConnectPlanOptionId } from "@/features/chat/connect-plan/connect-plan-types";
import { BrandIcon } from "@/kit";
import { derive, mixOklch, radius, useTokens, fontSize } from "../../theme";

function useChoiceLook() {
  const t = useTokens();
  return derive(t, "connect-plan-choices", (k) => ({
    fill: mixOklch(k.c.foreground, 3, "transparent"),
    hover: mixOklch(k.c.foreground, 8, "transparent"),
  }));
}

/**
 * Claude / ChatGPT / Gemini buttons under a message: the welcome from a
 * stella.sh guide, or a reply that called `connect_plan`. A tap starts that
 * plan's sign-in in the connect notice over the composer.
 */
export function ConnectPlanChoices({
  conversationId,
  recommended,
  continueAfter,
}: {
  conversationId: string | null;
  recommended?: ConnectPlanOptionId;
  continueAfter: boolean;
}) {
  const tokens = useTokens();
  const look = useChoiceLook();
  const plan = useConnectPlanChoices({ conversationId, ...(recommended ? { recommended } : {}), continueAfter });
  if (!plan) return null;
  return (
    <row id="connect-plan-choices" w="full" maxW={420} gap={8} role="group" label={plan.label}>
      {plan.choices.map((choice) => (
        <row
          key={choice.id}
          role="button"
          focusable
          label={choice.label}
          grow={1}
          basis={0}
          minW={0}
          h={38}
          px={12}
          align="center"
          justify="center"
          gap={8}
          radius={radius.lg}
          border={tokens.c.border}
          fill={look.fill}
          hoverFill={look.hover}
          focusFill={look.hover}
          cursor="pointer"
          onPress={() => plan.choose(choice.id)}
        >
          <BrandIcon brand={choice.brand} size={17} />
          <text size={fontSize.base} weight={600} color={tokens.c.textStrong} maxLines={1} truncate>
            {choice.label}
          </text>
        </row>
      ))}
    </row>
  );
}
