import type { MenuSection } from "@/platform/context-menu";
import { copyText } from "@/platform/context-menu";
import { translateNow as t } from "@/shared/i18n";
import {
  manualReadAloudStatus,
  toggleManualReadAloud,
} from "@/features/voice/services/read-aloud/manual-read-aloud";
import { removeNotSent, retryNotSent } from "@/features/chat/not-sent-recovery";

type CopyAttachment = {
  path?: string;
  url?: string;
  mimeType?: string;
  kind?: string;
  name?: string;
};

export const messageMenu =
  (options: {
    text: string;
    messageKey: string;
    renderedText?: () => string | null;
    copyAttachment?: CopyAttachment | null;
    onReply?: ((text: string) => void) | null;
    readAloud?: boolean;
    sendFailed?: boolean;
  }) =>
  (): MenuSection[] => {
    const source = options.text.trim();
    const rendered = options.renderedText?.()?.trim() || "";
    const sections: MenuSection[] = [];
    const copy: MenuSection = [];
    if (source) {
      copy.push({
        label: t("contextMenu.copyMessage"),
        run: () => copyText(rendered || source),
      });
      if (rendered && rendered !== source) {
        copy.push({
          label: t("contextMenu.copyAsMarkdown"),
          run: () => copyText(source),
        });
      }
    } else if (options.copyAttachment) {
      const attachment = options.copyAttachment;
      copy.push({
        label: t("contextMenu.copyMessage"),
        run: () => window.desktop?.media?.copyAttachment?.(attachment),
      });
    }
    if (copy.length > 0) sections.push(copy);
    const act: MenuSection = [];
    if (options.onReply && source) {
      const reply = options.onReply;
      act.push({
        label: t("app.chat.messageActions.reply"),
        run: () => reply(source),
      });
    }
    if (options.readAloud && source) {
      const playing = manualReadAloudStatus(options.messageKey) !== "idle";
      act.push({
        label: playing
          ? t("app.chat.messageActions.stopReading")
          : t("app.chat.messageActions.readAloud"),
        run: () => toggleManualReadAloud(options.messageKey, options.text),
      });
    }
    if (act.length > 0) sections.push(act);
    if (options.sendFailed) {
      sections.push([
        {
          label: t("contextMenu.retrySend"),
          run: () => retryNotSent(options.messageKey),
        },
        {
          label: t("contextMenu.removeMessage"),
          run: () => removeNotSent(options.messageKey),
        },
      ]);
    }
    return sections;
  };
