import { emoteReportMessage, emotesInText, type Emote } from "@stella/contracts/emotes";
import type { MenuSection } from "@/platform/context-menu";
import { backendClient } from "@/platform/backend/backend-client";
import { readFeedbackClientInfo } from "@/shell/sidebar/feedback-client-info";
import { translateNow as t } from "@/shared/i18n";
import type { EmoteLookup } from "@stella/contracts/emotes";
import { showToast } from "../kit/Toast";

export const reportEmote = async (emote: Emote): Promise<void> => {
  try {
    const info = await readFeedbackClientInfo();
    await backendClient.call("feedback.submit", {
      message: emoteReportMessage(emote),
      platform: info.platform,
      ...(info.appVersion ? { appVersion: info.appVersion } : {}),
    });
    showToast({ title: t("app.chat.emotes.reported", { name: emote.name }) });
  } catch (error) {
    showToast({ title: t("app.chat.emotes.reportFailed"), ...(error instanceof Error ? { description: error.message } : {}), variant: "error" });
  }
};

export const emoteReportSection = (emotes: readonly Emote[]): MenuSection | null => {
  if (emotes.length === 0) return null;
  const label = t("app.chat.emotes.report");
  if (emotes.length === 1) return [{ label, run: () => reportEmote(emotes[0]!) }];
  return [{ label, items: emotes.map((emote) => ({ label: emote.name, run: () => reportEmote(emote) })) }];
};

export const withEmoteReports = (build: () => MenuSection[], text: string, lookup: EmoteLookup): (() => MenuSection[]) => {
  const section = emoteReportSection(emotesInText(text, lookup));
  return section ? () => [...build(), section] : build;
};
