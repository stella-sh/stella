import { useEffect } from "react";
import { showToast } from "@/kit";
import { useT } from "@/shared/i18n";

export function CaptureErrorToastListener() {
  const t = useT();
  useEffect(() => {
    const off = window.desktop?.capture?.onRegionCaptureFailed?.(() => {
      showToast({
        title: t("shell.capture.failedTitle"),
        description: t("shell.capture.failedDescription"),
        variant: "error",
      });
    });
    return () => {
      off?.();
    };
  }, [t]);

  return null;
}
