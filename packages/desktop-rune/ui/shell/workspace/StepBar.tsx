import { memo } from "react";
import type { TaskStep } from "@stella/contracts/backend/activity";
import { useT } from "@/shared/i18n";
import { derive, mixOklch, radius, useTokens, type Tokens } from "../../theme";
import { stripLook } from "./activity-rows";

const activeFill = (t: Tokens) => derive(t, "step-bar-active", (t) => mixOklch(t.c.primary, 45, "transparent"));

/** One segment per step: finished ones filled, the current one half as strong, the rest just the track. */
export const StepBar = memo(function StepBar({ steps }: { steps: readonly TaskStep[] }) {
  const t = useTokens();
  const tr = useT();
  const track = stripLook(t).cell;
  const done = steps.filter((step) => step.status === "done").length;
  return (
    <row role="progressbar" label={`${tr("shell.topbar.progress")} ${done}/${steps.length}`} w="full" minW={0} h={3} gap={3}>
      {steps.map((step) => (
        <box
          key={step.key}
          grow={1}
          w={0}
          minW={1}
          h="full"
          radius={radius.full}
          fill={step.status === "done" ? t.c.primary : step.status === "in_progress" ? activeFill(t) : track}
          motion={{ dur: 0.25 }}
        />
      ))}
    </row>
  );
});