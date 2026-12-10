import { clipboard, ClipboardItem, nativeImage } from "../../host/platform/index.ts";
import { callRuntimeAppService } from "../services/runtime-app-services.js";
import { subscribe } from "./define.js";
import { browserBridgeStatus } from "./events.js";
import { t } from "../services/i18n-service.js";
/** @typedef {import("@stella/contracts/desktop/desktop-types").FileResult} FileResult */
/** @typedef {import("@stella/contracts/desktop/desktop-types").OkErrorResult} OkErrorResult */
const writeImageToClipboard = (image) => clipboard.write([
    new ClipboardItem({
        "image/png": new Blob([image.toPNG()], { type: "image/png" }),
    }),
]);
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
            /** @type {(pngBase64: string) => OkErrorResult | Promise<OkErrorResult>} */
            copyImage: async (pngBase64) => {
                const payload = { pngBase64 };
                try {
                    const image = nativeImage.createFromBuffer(Buffer.from(payload.pngBase64, "base64"));
                    if (image.isEmpty()) {
                        return { ok: false, error: t("desktop.files.couldNotReadImage") };
                    }
                    await writeImageToClipboard(image);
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
