import { showToast } from "@/kit";
import { translateNow } from "@/shared/i18n";

export function showReadAloudFailure(denied: boolean): void {
  showToast({
    description: denied
      ? translateNow("features.voice.readAloud.providerDeclined")
      : translateNow("features.voice.readAloud.failed"),
    variant: "error",
    duration: 8000,
  });
}
