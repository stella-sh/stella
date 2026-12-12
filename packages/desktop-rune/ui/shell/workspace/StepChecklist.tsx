import { memo } from "react";
import { plainLine, type TaskStep } from "@stella/contracts/backend/activity";
import { useT } from "@/shared/i18n";
import { Icon } from "../../kit";
import { fontSize, look, useTokens } from "../../theme";
import { STATUS_GLYPHS } from "./status-glyphs";

const MAX_PREVIEW = 6;
const rowText = look(fontSize.base, 400, { lh: 1.4 });

/** The timed preview follows the current step on a long plan; the manual menu shows every step. */
export const StepChecklist = memo(function StepChecklist({
  steps,
  compact = false,
  paused = false,
}: {
  steps: readonly TaskStep[];
  compact?: boolean;
  paused?: boolean;
}) {
  const tk = useTokens();
  const t = useT();
  const current = steps.findIndex((step) => step.status === "in_progress");
  const first = Math.max(0, Math.min((current < 0 ? steps.length : current) - 2, steps.length - MAX_PREVIEW));
  const shown = compact ? steps.slice(first, first + MAX_PREVIEW) : steps;
  return (
    <col role="list" label={t("shell.topbar.progress")} w="full" minW={0} gap={4}>
      {shown.map((step) => {
        const active = step.status === "in_progress";
        const glyph = step.status === "in_progress" ? (paused ? STATUS_GLYPHS.paused : STATUS_GLYPHS.working) : STATUS_GLYPHS[step.status];
        const quiet = step.status === "pending" || step.status === "skipped";
        const subject = plainLine(active && !paused && step.activeForm ? step.activeForm : step.subject);
        const outcome = step.status === "done" && step.outcome ? plainLine(step.outcome) : undefined;
        const text = outcome && outcome !== subject ? `${subject} · ${outcome}` : subject;
        return (
          <row key={step.key} w="full" minW={0} gap={8} align="start" title={text}>
            <box w={18} h={19} center shrink={false} inert>
              <Icon
                icon={glyph}
                size={16}
                color={active ? tk.c.interactive : quiet ? tk.c.textWeak : tk.c.textBase}
                spin={active && !paused ? 1.4 : undefined}
              />
            </box>
            <text
              {...rowText}
              grow={1}
              minW={0}
              weight={active ? 500 : 400}
              color={active ? tk.c.textStrong : quiet ? tk.c.textWeak : tk.c.textBase}
              maxLines={compact ? 1 : 3}
              truncate
            >
              {text}
            </text>
          </row>
        );
      })}
    </col>
  );
});
