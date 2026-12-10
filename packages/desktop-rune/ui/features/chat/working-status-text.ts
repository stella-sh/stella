import { translateArrayNow, translateNow } from "@/shared/i18n";
import {
  normalizeDisplayStatus,
  workingStatusRefOfText,
  workingStatusText,
  type WorkingStatusRef,
} from "@stella/contracts/working-status";

export function translateWorkingStatusRef(ref: WorkingStatusRef | undefined): string {
  if (!ref) return "";
  switch (ref.kind) {
    case "phrase":
      return translateArrayNow(`app.chat.working.status.${ref.list}`)[ref.index] ?? workingStatusText(ref);
    case "still":
      return translateNow(`app.chat.working.still.${ref.id}`);
    case "thinking":
      return translateNow("app.chat.working.thinking");
    case "thinkingLong":
      return translateNow("app.chat.working.thinkingLong");
    case "commandFailed":
      return translateNow("app.chat.working.commandFailed");
  }
}

export function translateWorkingStatusText(text: string | undefined): string | undefined {
  if (!text) return text;
  const ref = workingStatusRefOfText(text);
  return ref ? translateWorkingStatusRef(ref) : text;
}

export function normalizeTranslatedStatusText(statusText: string | undefined): string | undefined {
  const display = normalizeDisplayStatus(statusText);
  if (!display) return undefined;
  return display.ref ? translateWorkingStatusRef(display.ref) : display.text;
}
