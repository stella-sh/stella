import { translateNow } from "@/shared/i18n";

const blobToBase64 = async (blob: Blob): Promise<string> => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

export const copyImageBlob = async (blob: Blob): Promise<void> => {
  const result = await window.desktop?.media?.copyImage?.(await blobToBase64(blob));
  if (!result?.ok) throw new Error(result?.error ?? translateNow("shell.display.media.copyFailed"));
};
