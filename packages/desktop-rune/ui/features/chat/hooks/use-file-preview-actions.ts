import { useCallback, useState } from "react";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { useT } from "@/shared/i18n";

type UseFilePreviewActionsOptions = {
  sourcePath: string;
  suggestedName: string;
  copyText?: string;
};

export const useFilePreviewActions = ({
  sourcePath,
  suggestedName,
  copyText,
}: UseFilePreviewActionsOptions) => {
  const t = useT();
  const [actionStatus, setActionStatus] = useState<string | null>(null);

  const handleSave = useCallback(async () => {
    const result = await window.desktop?.system?.saveFileAs?.(
      sourcePath,
      suggestedName,
    );
    if (!result || result.canceled) return;
    setActionStatus(result.ok ? t("app.chat.filePreview.saved") : (result.error ?? t("app.chat.filePreview.saveFailed")));
  }, [sourcePath, suggestedName, t]);

  const handleCopy = useCallback(async () => {
    setActionStatus(
      (await copyTextToClipboard(copyText ?? sourcePath))
        ? t("app.chat.messageActions.copied")
        : t("app.chat.filePreview.copyFailed"),
    );
  }, [copyText, sourcePath, t]);

  return {
    actionStatus,
    handleSave,
    handleCopy,
  };
};
