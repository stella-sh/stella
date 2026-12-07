import type { ViewSnapshot } from "@stella/views/session";
import { useT } from "@/shared/i18n";
import { Icon, IconButton, Icons } from "../kit";
import { fontSize, look, useTokens } from "../theme";
import { PreviewProblem } from "../shell/display/preview-states";

const NOTE = look(fontSize.sm, 400, { lh: 1.45 });

// What a person sees when a view breaks. The view's own wording (a runtime error, a compile error, a budget it ran
// past) is for whoever writes the view: the view tool's result and the views log carry it, the screen doesn't.

/** The run ended on a problem, so what is still drawn no longer answers. A problem while it keeps running (a handler
 * that threw, a broken edit while the last good version runs on) changes nothing for the person using it. */
export const viewStopped = (snapshot: ViewSnapshot | null): boolean => Boolean(snapshot?.problem) && snapshot?.status === "failed";

/** A view that never drew. */
export function ViewFailed({ onRetry, size }: { onRetry?: () => void; size?: "regular" | "compact" }) {
  const t = useT();
  return <PreviewProblem title={t("app.apps.viewFailedTitle")} error={t("app.apps.viewFailedBody")} onRetry={onRetry} size={size} />;
}

/** A quiet line under a view whose run stopped, with a way to start it again. */
export function ViewStoppedNote({ id, onRetry, px = 12 }: { id: string; onRetry?: () => void; px?: number }) {
  const t = useT();
  const tk = useTokens();
  return (
    <row id={id} role="status" shrink={false} w="full" align="center" gap={8} px={px} py={6}>
      <Icon icon={Icons.stella.AlertCircle} size={14} color={tk.c.textMuted} />
      <text {...NOTE} color={tk.c.textWeak} grow={1} minW={0} maxLines={2} truncate>
        {t("app.apps.viewStopped")}
      </text>
      {onRetry ? <IconButton id={`${id}-restart`} icon={Icons.stella.RotateCcw} label={t("common.tryAgain")} size="sm" onPress={onRetry} /> : null}
    </row>
  );
}