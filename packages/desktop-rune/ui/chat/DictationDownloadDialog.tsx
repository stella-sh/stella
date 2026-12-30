import { localLanguageNames } from "@/features/dictation/services/local-languages";
import { useEffect, useRef, useState } from "react";
import { Button, Dialog, DialogBody, DialogTitle } from "@/kit";
import { useT } from "@/shared/i18n";
import { fontSize, useTokens } from "@/theme";
import { dictationLocales, invalidateOnDeviceDictation } from "@/features/dictation/services/on-device-dictation";

export function DictationDownloadDialog({ size, language, finish }: { size: number; language?: string; finish: (ready: boolean) => void }) {
  const t = useT();
  const { c } = useTokens();
  const [percent, setPercent] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const busy = percent !== null;
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => { closed.current = true; };
  }, []);

  const close = (ready: boolean) => {
    if (closed.current) return;
    closed.current = true;
    finish(ready);
  };

  const download = async () => {
    const api = window.desktop?.dictation;
    if (!api || busy) return;
    const locales = language ? [language] : dictationLocales();
    setPercent(0);
    setFailed(false);
    let polling = false;
    const timer = setInterval(() => {
      if (polling || closed.current) return;
      polling = true;
      void api.onDeviceStatus({ locales }).then((status) => {
        if (status.available && status.setup) {
          const progress = Math.min(99, Math.floor(((size - status.setup.totalBytes + status.setup.receivedBytes) / size) * 100));
          setPercent((current) => current === null ? null : Math.max(current, progress));
        }
      }).catch(() => undefined).finally(() => { polling = false; });
    }, 300);
    try {
      await api.onDeviceDownload({ locales });
      invalidateOnDeviceDictation();
      close(true);
    } catch {
      setPercent(null);
      setFailed(true);
    } finally {
      clearInterval(timer);
    }
  };

  const prompt = busy ? t("features.dictation.setup.title", { percent: String(percent) })
    : t(failed ? "features.dictation.setup.failedTitle" : "features.dictation.setup.prompt");
  const title = language && !busy && !failed ? `${prompt} · ${localLanguageNames[language] ?? language}` : prompt;
  return (
    <Dialog id="dictation-download" open fit label={title} onOpenChange={(open) => { if (!open) close(false); }}>
      <DialogBody>
        <col w="full" px={24} py={20} gap={12} align="stretch">
          <DialogTitle>{title}</DialogTitle>
          <text size={fontSize.base} lineHeight={fontSize.base * 1.5} color={c.textBase}>
            {t("features.dictation.setup.detail", { size: Math.round(size / 1024 / 1024) })}
          </text>
          <row w="full" justify="end" gap={10} mt={4}>
            <Button onPress={() => close(false)}>{t(busy ? "common.close" : "common.cancel")}</Button>
            {!busy ? <Button variant="primary" onPress={() => void download()}>
              {t(failed ? "common.tryAgain" : "features.dictation.setup.download")}
            </Button> : null}
          </row>
        </col>
      </DialogBody>
    </Dialog>
  );
}