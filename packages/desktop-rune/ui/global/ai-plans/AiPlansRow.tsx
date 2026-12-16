import { useT } from "@/shared/i18n";
import { Icon, Icons, focusRingFor } from "../../kit";
import { fontSize, look, mix, radius, useTokens } from "../../theme";
import { aiPlansDialog } from "./ai-plans-dialog-store";
import { preloadAiPlans } from "./AiPlansDialogHost";
import { ConnectedPlanMarks, usePlansConnectedAnywhere } from "./connected-plans";

export function AiPlansRow({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  const tk = useTokens();
  const plans = usePlansConnectedAnywhere();
  return (
    <col w="full" shrink={false}>
      <box w="full" h={1} fill={mix(tk.c.foreground, 8, "transparent")} />
      <row
        id="models-ai-plans"
        role="button"
        focusable
        focusRing={focusRingFor(tk)}
        w="full"
        minH={32}
        mt={6}
        mb={2}
        pl={4}
        pr={8}
        gap={8}
        align="center"
        radius={radius.md}
        hoverFill={mix(tk.c.foreground, 5, "transparent")}
        onHover={(inside: boolean) => inside && preloadAiPlans()}
        onPress={() => {
          onOpen();
          aiPlansDialog.open();
        }}
      >
        <text {...look(fontSize.sm, 400, { lh: 1.4 })} color={tk.c.textWeak} grow={1} shrink minW={0} truncate>
          {t("settings.tabs.ai")}
        </text>
        <ConnectedPlanMarks plans={plans} />
        <Icon icon={Icons.stella.ChevronRight} size={14} color={tk.c.textWeak} />
      </row>
    </col>
  );
}
