import { translateNow } from "@/shared/i18n";
export async function requestBrowserMicrophoneAccess(): Promise<void> {
  const mediaDevices = navigator.mediaDevices;
  if (!mediaDevices?.getUserMedia) {
    throw new Error(translateNow("settings.errors.microphoneRequestUnavailable"));
  }
  const stream = await mediaDevices.getUserMedia({ audio: true });
  stream.getTracks().forEach((track) => track.stop());
}
