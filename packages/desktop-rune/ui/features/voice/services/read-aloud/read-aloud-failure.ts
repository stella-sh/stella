import { showToast } from "@/kit";
import { translateNow } from "@/shared/i18n";

// The speech provider refused this text: say so instead of going quiet.
export function showReadAloudDeclined(): void {
  showToast({
    description: translateNow("features.voice.readAloud.providerDeclined"),
    variant: "error",
    duration: 8000,
  });
}
