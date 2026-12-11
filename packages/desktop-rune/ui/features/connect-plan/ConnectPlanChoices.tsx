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

export function ConnectPlanChoices({
  conversationId,
  recommended,
  continueAfter,
  only,
  anyModel,
  onChoose,
}: {
  conversationId: string | null;
  recommended?: ConnectPlanOptionId;
  continueAfter: boolean;
  only?: readonly ConnectPlanOptionId[];
  anyModel?: boolean;
  /** Called as a plan's sign-in starts (say, to close the dialog the buttons sit in). */
  onChoose?: (id: ConnectPlanOptionId) => void;
}) {
  const tokens = useTokens();
  const look = useChoiceLook();
  const plan = useConnectPlanChoices({ conversationId, ...(recommended ? { recommended } : {}), continueAfter, ...(only ? { only } : {}), ...(anyModel ? { anyModel } : {}) });
  if (!plan) return null;
  return (
    <row id="connect-plan-choices" w="full" maxW={420} gap={8} role="group" label={plan.label}>
      {plan.choices.map((choice) => (
        <row
          key={choice.id}
          id={`connect-plan-choice-${choice.id}`}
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
          onPress={() => {
            plan.choose(choice.id);
            onChoose?.(choice.id);
          }}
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
