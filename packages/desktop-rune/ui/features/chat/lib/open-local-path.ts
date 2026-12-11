import {
  deviceFileNoPreviewText,
  deviceFileUnavailableText,
} from "@stella/contracts/device-files";
import { translateNow } from "@/shared/i18n";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { showToast } from "@/kit";
import { displayPayloadForStellaFile } from "./stella-file-links";

const ipcErrorMessage = (caught: unknown): string =>
  (caught instanceof Error ? caught.message : String(caught)).replace(
    /^Error invoking remote method '[^']*': (?:\w*Error: )?/u,
    "",
  );

export type OpenLocalPathOptions = {
  fromDocument?: boolean;
};

export const openLocalPath = async (
  filePath: string,
  options: OpenLocalPathOptions = {},
): Promise<string | null> => {
  const payload = displayPayloadForStellaFile(filePath, Date.now());
  if (payload) {
    openDisplayPayloadTab(payload);
    return null;
  }
  const statPath = window.desktop?.display?.statPath;
  const stat = statPath
    ? await statPath(filePath).then(
        (value) => ({ ok: true as const, value }),
        (caught: unknown) => ({ ok: false as const, message: ipcErrorMessage(caught) }),
      )
    : null;
  if (stat?.ok && stat.value.deviceName) {
    if (stat.value.kind === "directory") {
      openDisplayPayloadTab({ kind: "folder", filePath, createdAt: Date.now() });
      return null;
    }
    return deviceFileNoPreviewText(filePath, stat.value.deviceName, translateNow);
  }
  if (stat && !stat.ok && stat.message) return stat.message;
  const api = window.desktop?.system;
  if (options.fromDocument) {
    if (stat?.ok && stat.value.kind === "directory") {
      openDisplayPayloadTab({ kind: "folder", filePath, createdAt: Date.now() });
      return null;
    }
    if (!stat?.ok || !api?.showItemInFolder) {
      return deviceFileUnavailableText(null, filePath, translateNow);
    }
    api.showItemInFolder(filePath);
    return null;
  }
  if (!api?.openPath) return deviceFileUnavailableText(null, filePath, translateNow);
  const result = await api.openPath(filePath).catch(() => null);
  if (result?.ok) return null;
  return result?.error || deviceFileUnavailableText(null, filePath, translateNow);
};

export const showOpenPathError = (error: string) => {
  showToast({ description: error, variant: "error" });
};

export const openLocalPathOrExplain = (
  filePath: string,
  options: OpenLocalPathOptions = {},
) => {
  void openLocalPath(filePath, options).then((error) => {
    if (error) showOpenPathError(error);
  });
};
