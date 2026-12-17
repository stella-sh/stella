import type { DeviceFileLocation } from "@stella/contracts/backend/drive";
import { DEVICE_FILE_COPY_LIMITS, deviceFileCopyDigestFolderOf, isLinkedFilePath } from "@stella/contracts/device-files";
import { isAssetDocumentPath, relativeHtmlAssetPaths, relativeMarkdownImagePaths, resolveRelativeHtmlAsset } from "@stella/contracts/html-relative-assets";
import { backendClient, readBackendAccountEpoch } from "@/platform/backend/backend-client";

export const isPublishedDocument = (path: string) =>
  isAssetDocumentPath(path) && (isLinkedFilePath(path) || /^[a-f0-9]{12}$/u.test(deviceFileCopyDigestFolderOf(path) ?? ""));

/** A document and each of its assets have independent copy slots. Neither the
 * name of the local machine nor a path guessed from a slot identifies a source.
 * Resolve only explicit references, on the device that published this file. */
export async function documentAssets(path: string, text: string, signal: AbortSignal) {
  const epoch = readBackendAccountEpoch();
  const current = () => !signal.aborted && epoch === readBackendAccountEpoch();
  if (!isPublishedDocument(path)) return null;
  const { files } = await backendClient.call("drive.locateDeviceFiles", { paths: [path] });
  const doc = files.find(file => file.linkedPath === path || file.drivePath === path);
  if (!doc?.deviceId || !current()) return null;
  const { deviceId, sourcePath: documentPath } = doc;
  const references = /\.html?$/iu.test(documentPath) ? relativeHtmlAssetPaths : relativeMarkdownImagePaths;
  const paths = references(text, documentPath);
  const found = new Map<string, DeviceFileLocation>();
  const requested = new Set<string>();
  async function locate(batch: string[]) {
    if (!current()) return;
    for (const item of batch) requested.add(item);
    // During a rolling upgrade the older locator can reject the device filter.
    // Even then accept only registrations matching both the device and source.
    const result = await backendClient.call("drive.locateDeviceFiles", { paths: batch, deviceId }).catch(error => {
      if (!current() || error?.code !== "BAD_REQUEST") throw error;
      return backendClient.call("drive.locateDeviceFiles", { paths: batch });
    });
    for (const file of result.files) {
      if (file.deviceId === deviceId && requested.has(file.sourcePath) && file.linkedPath && isLinkedFilePath(file.linkedPath)) {
        found.set(file.sourcePath, file);
      }
    }
  }
  const max = DEVICE_FILE_COPY_LIMITS.maxLocatePaths;
  for (let i = 0; i < paths.length; i += max) await locate(paths.slice(i, i + max));
  const get = (source: string) => current() ? found.get(source)?.linkedPath : undefined;
  return {
    documentPath,
    // Only the static embedder can request further references from stylesheets
    // and scripts. WebView messages and clicks consult the frozen list instead.
    async asset(source: string) {
      if (!requested.has(source)) await locate([source]);
      return get(source);
    },
    link(href: string) {
      const source = resolveRelativeHtmlAsset(documentPath, href);
      return source && paths.includes(source) ? get(source) : undefined;
    },
  };
}

export type DocumentAssets = NonNullable<Awaited<ReturnType<typeof documentAssets>>>;
