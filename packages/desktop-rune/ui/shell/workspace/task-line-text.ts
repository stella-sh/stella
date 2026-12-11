import { taskLineParts, type TaskLineParts } from "@stella/contracts/task-line";
import { translateNow } from "@/shared/i18n";

const partsText = (parts: TaskLineParts): string =>
  translateNow(`taskLine.${parts.key}`, {
    ...parts.params,
    ...(parts.inner ? { inner: partsText(parts.inner) } : {}),
  });

export const taskLineText = (line: string): string => {
  const parts = taskLineParts(line);
  return parts ? partsText(parts) : line;
};
