import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { clipboard, ClipboardItem, nativeImage } from "../../host/platform/index.ts";
import { callRuntimeAppService } from "../services/runtime-app-services.js";
import { readyDriveFile } from "../services/drive-files.js";
import { subscribe } from "./define.js";
import { browserBridgeStatus } from "./events.js";
import { t } from "../services/i18n-service.js";
/** @typedef {import("@stella/contracts/desktop/desktop-types").FileResult} FileResult */
/** @typedef {import("@stella/contracts/desktop/desktop-types").OkErrorResult} OkErrorResult */
const writeImageToClipboard = async (image) => {
    const png = image.toPNG();
    if (!png.length) throw new Error(t("desktop.files.couldNotReadImage"));
    await clipboard.write([new ClipboardItem({ "image/png": new Blob([png], { type: "image/png" }) })]);
};
export const createBrowserApi = (options) => {
    return {
        media: {
            /** @type {(url: string, fileName: string) => FileResult | Promise<FileResult>} */
            saveOutput: async (url, fileName) => {
                const payload = { url, fileName };
                const stellaDataDir = options.getStellaDataDir();
                if (!stellaDataDir) {
                    return { ok: false, error: "Stella root not initialized" };
                }
                try {
                    return await callRuntimeAppService("saveMediaOutput", {
                        url: payload?.url,
                        fileName: payload?.fileName,
                    });
                }
                catch (error) {
                    return { ok: false, error: error.message };
                }
            },
            // A picture, video or sound from this computer, copied in as it is: saveOutput
            // takes a link or a picture's bytes, never a file.
            /** @type {(sourcePath: string) => FileResult | Promise<FileResult>} */
            importFile: async (sourcePath) => {
                const stellaDataDir = options.getStellaDataDir();
                if (!stellaDataDir) {
                    return { ok: false, error: "Stella root not initialized" };
                }
                try {
                    const notReady = await readyDriveFile(sourcePath);
                    if (notReady) {
                        return { ok: false, error: notReady };
                    }
                    const dir = path.join(stellaDataDir, "media", "outputs");
                    await mkdir(dir, { recursive: true });
                    const name = path.basename(sourcePath).replace(/[^A-Za-z0-9._-]/g, "_").slice(-120);
                    const target = path.join(dir, `imported-${randomUUID().slice(0, 8)}-${name}`);
                    await copyFile(sourcePath, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
                    return { ok: true, path: target };
                }
                catch (error) {
                    return { ok: false, error: error.message };
                }
            },
            // Any picture format the app shows: it goes on the clipboard as PNG.
            /** @type {(imageBase64: string) => OkErrorResult | Promise<OkErrorResult>} */
            copyImage: async (imageBase64) => {
                try {
                    await writeImageToClipboard(nativeImage.createFromBuffer(Buffer.from(imageBase64, "base64")));
                    return { ok: true };
                }
                catch (error) {
                    return { ok: false, error: error.message };
                }
            },
            // Copy a sent message's attachment to the clipboard. Images go on as a
            // real image (built from the on-disk path, falling back to a data URL);
            // everything else falls back to writing the file path as text — Electron
            // exposes no cross-platform "put a file object on the clipboard" API, so
            // a path-as-text drop is the least-surprising, most-portable behavior.
            /** @type {(payload: { path?: string; url?: string; mimeType?: string; kind?: string; name?: string; }) => { ok: boolean; mode?: "image" | "path"; error?: string } | Promise<{ ok: boolean; mode?: "image" | "path"; error?: string }>} */
            copyAttachment: async (payload) => {
                try {
                    const url = typeof payload?.url === "string" ? payload.url : "";
                    const explicitPath =
                        typeof payload?.path === "string" ? payload.path : "";
                    const mimeType =
                        typeof payload?.mimeType === "string" ? payload.mimeType : "";
                    const kind = typeof payload?.kind === "string" ? payload.kind : "";
                    const dataUrl = url.startsWith("data:") ? url : "";
                    const filePath =
                        explicitPath ||
                        (url && !dataUrl && !/^https?:\/\//i.test(url) ? url : "");
                    const looksImage =
                        mimeType.startsWith("image/") ||
                        dataUrl.startsWith("data:image/") ||
                        (kind !== "file" && !mimeType);
                    if (looksImage) {
                        let image = null;
                        if (filePath) {
                            image = nativeImage.createFromPath(filePath);
                        }
                        if ((!image || image.isEmpty()) && dataUrl) {
                            image = nativeImage.createFromDataURL(dataUrl);
                        }
                        if (image && !image.isEmpty()) {
                            await writeImageToClipboard(image);
                            return { ok: true, mode: /** @type {const} */ ("image") };
                        }
                    }
                    if (filePath) {
                        await clipboard.writeText(filePath);
                        return { ok: true, mode: /** @type {const} */ ("path") };
                    }
                    return { ok: false, error: t("desktop.files.nothingCopyableInAttachment") };
                }
                catch (error) {
                    return { ok: false, error: error.message };
                }
            },
        },
        clipboard: {
            // The page's own clipboard API refuses a write that doesn't follow a click
            // within a few seconds (a link fetched first, a native menu item), so the
            // app's text copies go through here.
            /** @type {(textArg: string) => OkErrorResult | Promise<OkErrorResult>} */
            writeText: (textArg) => {
                const payload = { text: textArg };
                const text = typeof payload?.text === "string" ? payload.text : "";
                if (!text) {
                    return { ok: false, error: t("desktop.files.nothingToCopy") };
                }
                try {
                    clipboard.writeText(text);
                    return { ok: true };
                }
                catch (error) {
                    return { ok: false, error: error.message };
                }
            },
        },
        browser: {
            onBridgeStatus: subscribe(browserBridgeStatus),
        },
    };
};
