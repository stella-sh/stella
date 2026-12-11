import type { OnDeviceDictationStatus } from "@stella/contracts/desktop/desktop-types";
import { dismissComposerNotice, showComposerNotice } from "@/features/chat/composer-notice-store";
import { translateNow } from "@/shared/i18n";
import { dictationLocales, invalidateOnDeviceDictation } from "./on-device-dictation";

const NOTICE_ID = "local-dictation-setup";
const POLL_MS = 500;
const FAILED_SHOWN_MS = 8_000;

let following = false;

const freshStatus = async (): Promise<OnDeviceDictationStatus | null> => {
  const status = window.desktop?.dictation?.onDeviceStatus;
  if (!status) return null;
  return await status({ locales: dictationLocales() }).catch(() => null);
};

const percentOf = (received: number, total: number): number =>
  total > 0 ? Math.min(99, Math.floor((received / total) * 100)) : 0;

export const followLocalDictationSetup = async (): Promise<void> => {
  if (following) return;
  following = true;
  let closed = false;
  const onClose = () => {
    closed = true;
  };
  try {
    while (!closed) {
      const status = await freshStatus();
      const setup = status?.available === true && status.engine === "phonon" ? status.setup : undefined;
      if (!setup) {
        dismissComposerNotice(NOTICE_ID);
        invalidateOnDeviceDictation();
        return;
      }
      if (setup.error) {
        showComposerNotice({
          id: NOTICE_ID,
          conversationId: null,
          kind: "setup",
          title: translateNow("features.dictation.setup.failedTitle"),
          description: translateNow("features.dictation.setup.failedBody"),
        });
        setTimeout(() => dismissComposerNotice(NOTICE_ID), FAILED_SHOWN_MS);
        return;
      }
      showComposerNotice({
        id: NOTICE_ID,
        conversationId: null,
        kind: "setup",
        title: translateNow("features.dictation.setup.title", {
          percent: String(percentOf(setup.receivedBytes, setup.totalBytes)),
        }),
        description: translateNow("features.dictation.setup.body"),
        onClose,
      });
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  } finally {
    following = false;
  }
};
