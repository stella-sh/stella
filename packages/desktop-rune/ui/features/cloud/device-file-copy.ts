import { translateNow } from "@/shared/i18n";
import { backendClient, readBackendAccountEpoch } from "@/platform/backend/backend-client";
import {
  deviceFileElsewhereMessage,
  isLinkedFilePath,
  pickDeviceFileLocation,
} from "@stella/contracts/device-files";
import {
  fetchWithInactivity,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

export type DeviceFileCopyRead = {
  bytes: Uint8Array;
  mimeType: string;
  truncated: boolean;
  missing: false;
};

/** Use only the path the owner's directory returned for this exact source. A virtual path is
 * never constructed from user text, nor passed on to public sharing or peer reads. */
export const locateReplyFile = async (filePath: string) => {
  const epoch = readBackendAccountEpoch();
  const { files } = await backendClient.call("drive.locateDeviceFiles", { paths: [filePath] });
  if (epoch !== readBackendAccountEpoch()) throw new Error(translateNow("cloudDrive.file.copyLoadFailed"));
  const location = pickDeviceFileLocation(files, filePath);
  if (!location) return null;
  const linked = location.linkedPath;
  const path = location.drivePath || (linked && isLinkedFilePath(linked) ? linked : null);
  return { ...location, path };
};

export const readDeviceFileCopy = async (
  filePath: string,
  maxBytes: number = DEFAULT_MAX_BYTES,
): Promise<DeviceFileCopyRead | null> => {
  const location = await locateReplyFile(filePath);
  if (!location) return null;
  // Ambient reads (including relative document assets) must stay copy-only. Only a
  // reply opened by its owner should ask for the live source.
  if (!location.drivePath) {
    throw new Error(deviceFileElsewhereMessage(location.deviceName));
  }
  const { url, contentType, sizeBytes } = await backendClient.call("drive.fileUrl", {
    path: location.drivePath,
  });
  // Request one extra byte beyond maxBytes when the file is larger so truncation detection stays
  // exact without downloading the remainder of a large Drive object.
  const headers: Record<string, string> =
    maxBytes > 0 && typeof sizeBytes === "number" && sizeBytes > maxBytes
      ? { range: `bytes=0-${maxBytes}` }
      : {};
  const response = await fetchWithInactivity(
    fetch,
    url,
    { headers },
    {
      label: "Drive file",
      idleMs: REQUEST_BUDGET_MS.transferIdle,
    },
  );
  if (!response.ok || !response.body) {
    throw new Error(translateNow("cloudDrive.file.copyLoadFailed"));
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - size;
      chunks.push(value.subarray(0, remaining));
      size += Math.min(value.length, remaining);
      if (value.length > remaining) {
        truncated = true;
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return {
    bytes,
    truncated,
    mimeType: contentType || "application/octet-stream",
    missing: false,
  };
};
