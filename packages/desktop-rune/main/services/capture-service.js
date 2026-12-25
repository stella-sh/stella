import { desktopCapturer, screen, } from '../../host/platform/index.ts';
import { globalShortcut } from '../../host/platform/index.ts';
import { toChatContextWindow } from '../types.js';
import { STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES, captureRegionScreenshotNative, captureWindowScreenshot, } from '../window-capture.js';
import { hasMacPermission } from '../utils/macos-permissions.js';
import { computeTargetDims } from '../vision-coordinate-space.js';
import { captureRegionFailed, chatContextUpdated } from "../api/events.js";
const CAPTURE_OVERLAY_HIDE_DELAY_MS = 80;
export class CaptureService {
    options;
    pendingChatContext = null;
    /** @type {Promise<void> | null} */
    restoring = null;
    chatContextVersion = 0;
    lastBroadcastChatContextVersion = -1;
    pendingRegionCaptureResolve = null;
    pendingRegionCapturePromise = null;
    constructor(options) {
        this.options = options;
    }
    emptyContext() {
        return {
            window: null,
            browserUrl: null,
            selectedText: null,
            windowAxTree: null,
            regionScreenshots: [],
        };
    }
    /** What is attached, once what was kept has been read; fails if that couldn't be read and nothing is attached since. */
    async settledChatContext() {
        await this.restoring?.catch((error) => {
            if (!this.pendingChatContext) throw error;
        });
        return this.pendingChatContext;
    }
    getChatContextSnapshot() {
        return this.pendingChatContext;
    }
    setPendingChatContext(next) {
        this.pendingChatContext = next;
        this.chatContextVersion += 1;
        this.options.attachments?.keep(next);
    }
    restoreAttachments() {
        this.restoring = this.readKeptAttachments();
        this.restoring.catch((error) => console.warn("[capture] kept attachments couldn't be read:", error));
        return this.restoring;
    }
    async readKeptAttachments() {
        const before = this.chatContextVersion;
        const kept = await this.options.attachments?.read();
        if (!kept || this.pendingChatContext) return;
        // Cleared meanwhile, as when someone else signed in: what was kept must not come back.
        if (this.chatContextVersion !== before) return this.options.attachments?.keep(null);
        this.setPendingChatContext({ ...this.emptyContext(), ...kept });
        this.broadcastChatContext();
    }
    broadcastChatContext() {
        chatContextUpdated.broadcast(this.options.window.getAllWindows(), {
            context: this.pendingChatContext,
            version: this.chatContextVersion,
        });
        this.lastBroadcastChatContextVersion = this.chatContextVersion;
    }
    upsertShowCapture(capture, { add = false } = {}) {
        const ctx = this.getChatContextSnapshot() ?? this.emptyContext();
        const list = ctx.showCaptures ?? [];
        const index = list.findIndex((entry) => entry.id === capture.id);
        if (index < 0 && !add)
            return false;
        const next = index < 0
            ? [...list, capture]
            : list.map((entry) => (entry.id === capture.id ? { ...entry, ...capture } : entry));
        this.setPendingChatContext({ ...ctx, showCaptures: next });
        this.broadcastChatContext();
        return true;
    }
    clearTransientContext() {
        const current = this.pendingChatContext;
        if (current?.regionScreenshots?.length || current?.showCaptures?.length) {
            this.setPendingChatContext({
                ...this.emptyContext(),
                regionScreenshots: current.regionScreenshots ?? [],
                ...(current.showCaptures?.length ? { showCaptures: current.showCaptures } : {}),
            });
        }
        else {
            this.setPendingChatContext(null);
        }
    }
    resetForHardReset() {
        this.setPendingChatContext(null);
        this.lastBroadcastChatContextVersion = -1;
        this.cancelRegionCapture();
    }
    removeScreenshot(index) {
        if (!this.pendingChatContext?.regionScreenshots) {
            return;
        }
        const next = [...this.pendingChatContext.regionScreenshots];
        next.splice(index, 1);
        this.setPendingChatContext({
            ...this.pendingChatContext,
            regionScreenshots: next,
        });
    }
    commitRegionCaptureResult(result) {
        if (result === null) {
            return false;
        }
        const merged = this.mergeRegionCaptureResult(result);
        if (!merged) {
            captureRegionFailed.broadcast(this.options.window.getAllWindows());
        }
        return merged;
    }
    mergeRegionCaptureResult(result) {
        if (!result || (!result.screenshot && !result.window)) {
            return false;
        }
        const ctx = this.getChatContextSnapshot() ?? this.emptyContext();
        const isWindowClick = Boolean(result.window && result.screenshot);
        const isRegionSelection = Boolean(result.screenshot && !result.window);
        const existing = ctx.regionScreenshots ?? [];
        const carriedPreviousWindowShot = isWindowClick && ctx.windowScreenshot ? [ctx.windowScreenshot] : [];
        const nextScreenshots = result.screenshot
            ? isWindowClick
                ? [...existing, ...carriedPreviousWindowShot]
                : [...existing, result.screenshot]
            : existing;
        const nextWindow = isWindowClick ? result.window : ctx.window;
        const nextWindowScreenshot = isWindowClick
            ? result.screenshot
            : (ctx.windowScreenshot ?? null);
        this.setPendingChatContext({
            ...ctx,
            window: nextWindow,
            windowScreenshot: nextWindowScreenshot,
            windowContextEnabled: isRegionSelection
                ? ctx.windowContextEnabled
                : result.window
                    ? undefined
                    : ctx.windowContextEnabled,
            regionScreenshots: nextScreenshots,
        });
        this.broadcastChatContext();
        return true;
    }
    getDisplayForPoint(point) {
        const targetPoint = point ?? screen.getCursorScreenPoint();
        return screen.getDisplayNearestPoint(targetPoint);
    }
    getDisplayScaleFactor(display) {
        return process.platform === 'darwin' ? 1 : (display.scaleFactor ?? 1);
    }
    toNativeScreenPoint(point) {
        const display = screen.getDisplayNearestPoint(point);
        const scaleFactor = this.getDisplayScaleFactor(display);
        return {
            display,
            scaleFactor,
            x: Math.round(point.x * scaleFactor),
            y: Math.round(point.y * scaleFactor),
        };
    }
    async getDisplaySource(display) {
        if (!hasMacPermission('screen'))
            return null;
        const scaleFactor = display.scaleFactor ?? 1;
        const thumbnailSize = {
            width: Math.floor(display.size.width * scaleFactor),
            height: Math.floor(display.size.height * scaleFactor),
        };
        const pickSource = (sources) => {
            const preferred = sources.find((source) => source.display_id === String(display.id));
            return preferred ?? sources[0] ?? null;
        };
        let sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize,
        });
        let source = pickSource(sources);
        if (!source || source.thumbnail.isEmpty()) {
            await new Promise((r) => setTimeout(r, 120));
            sources = await desktopCapturer.getSources({
                types: ['screen'],
                thumbnailSize,
            });
            source = pickSource(sources);
        }
        if (!source) {
            return null;
        }
        return { source, scaleFactor };
    }
    buildVisionScreenshotFromImage(image, logicalBounds) {
        const sourceSize = image.getSize();
        const scaleFactorX = logicalBounds.width > 0 ? sourceSize.width / logicalBounds.width : 1;
        const scaleFactorY = logicalBounds.height > 0 ? sourceSize.height / logicalBounds.height : 1;
        const scaleFactor = Math.max(scaleFactorX, scaleFactorY, 1);
        const [targetWidth, targetHeight] = computeTargetDims(logicalBounds.width, logicalBounds.height, scaleFactor);
        const resized = sourceSize.width === targetWidth && sourceSize.height === targetHeight
            ? image
            : image.resize({
                width: targetWidth,
                height: targetHeight,
                quality: 'good',
            });
        return {
            dataUrl: resized.toDataURL(),
            width: targetWidth,
            height: targetHeight,
            coordinateSpace: {
                x: logicalBounds.x,
                y: logicalBounds.y,
                logicalWidth: logicalBounds.width,
                logicalHeight: logicalBounds.height,
                sourceWidth: sourceSize.width,
                sourceHeight: sourceSize.height,
                targetWidth,
                targetHeight,
            },
        };
    }
    async captureDisplayScreenshot(display) {
        const result = await this.getDisplaySource(display);
        if (!result)
            return null;
        const image = result.source.thumbnail;
        const png = image.toPNG();
        const size = image.getSize();
        return {
            dataUrl: `data:image/png;base64,${png.toString('base64')}`,
            width: size.width,
            height: size.height,
        };
    }
    async captureRegionScreenshot(display, selection) {
        if (process.platform === 'win32') {
            const scaleFactor = this.getDisplayScaleFactor(display);
            const native = await captureRegionScreenshotNative((display.bounds.x + selection.x) * scaleFactor, (display.bounds.y + selection.y) * scaleFactor, selection.width * scaleFactor, selection.height * scaleFactor);
            if (native)
                return native;
        }
        const result = await this.getDisplaySource(display);
        if (!result)
            return null;
        const image = result.source.thumbnail;
        const size = image.getSize();
        const cropX = Math.max(0, Math.round(selection.x * result.scaleFactor));
        const cropY = Math.max(0, Math.round(selection.y * result.scaleFactor));
        const cropWidth = Math.min(size.width - cropX, Math.round(selection.width * result.scaleFactor));
        const cropHeight = Math.min(size.height - cropY, Math.round(selection.height * result.scaleFactor));
        if (cropWidth <= 0 || cropHeight <= 0) {
            return null;
        }
        const cropped = cropX === 0 && cropY === 0 && cropWidth === size.width && cropHeight === size.height
            ? image
            : image.crop({
                x: cropX,
                y: cropY,
                width: cropWidth,
                height: cropHeight,
            });
        const png = cropped.toPNG();
        const cropSize = cropped.getSize();
        return {
            dataUrl: `data:image/png;base64,${png.toString('base64')}`,
            width: cropSize.width,
            height: cropSize.height,
        };
    }
    async withCaptureContext(fn) {
        this.options.overlay.endRegionCapture();
        await new Promise((r) => setTimeout(r, CAPTURE_OVERLAY_HIDE_DELAY_MS));
        return await fn();
    }
    async withSuspendedRegionCapture(fn) {
        this.options.overlay.suspendRegionCaptureForScreenshot();
        await new Promise((r) => setTimeout(r, CAPTURE_OVERLAY_HIDE_DELAY_MS));
        try {
            return await fn();
        }
        finally {
            this.options.overlay.restoreRegionCaptureAfterScreenshot();
        }
    }
    toScreenPoint(overlayRelative) {
        const regionBounds = this.options.overlay.getOverlayBounds();
        if (!regionBounds)
            return overlayRelative;
        const dipX = regionBounds.x + overlayRelative.x;
        const dipY = regionBounds.y + overlayRelative.y;
        const { x, y } = this.toNativeScreenPoint({ x: dipX, y: dipY });
        return {
            x,
            y,
        };
    }
    resetRegionCapture() {
        this.pendingRegionCaptureResolve = null;
        this.pendingRegionCapturePromise = null;
        try {
            globalShortcut.unregister('Escape');
        }
        catch {}
        this.options.overlay.endRegionCapture();
    }
    async startRegionCapture() {
        if (this.pendingRegionCapturePromise) {
            return this.pendingRegionCapturePromise;
        }
        globalShortcut.register('Escape', () => {
            this.cancelRegionCapture();
        });
        this.options.overlay.startRegionCapture();
        this.pendingRegionCapturePromise = new Promise((resolve) => {
            this.pendingRegionCaptureResolve = resolve;
        });
        return this.pendingRegionCapturePromise;
    }
    async finalizeRegionCapture(selection) {
        if (!this.pendingRegionCaptureResolve) {
            this.resetRegionCapture();
            return;
        }
        const resolve = this.pendingRegionCaptureResolve;
        const result = await this.prepareRegionSelection(selection);
        resolve(result);
        this.resetRegionCapture();
    }
    async prepareRegionSelection(selection) {
        let screenshot = null;
        try {
            screenshot = await this.withSuspendedRegionCapture(async () => {
                const regionBounds = this.options.overlay.getOverlayBounds();
                const globalX = (regionBounds?.x ?? 0) + selection.x;
                const globalY = (regionBounds?.y ?? 0) + selection.y;
                const centerX = globalX + selection.width / 2;
                const centerY = globalY + selection.height / 2;
                const display = screen.getDisplayNearestPoint({
                    x: centerX,
                    y: centerY,
                });
                return this.captureRegionScreenshot(display, {
                    x: globalX - display.bounds.x,
                    y: globalY - display.bounds.y,
                    width: selection.width,
                    height: selection.height,
                });
            });
        }
        catch (error) {
            console.debug('[capture] region capture failed:', error.message);
        }
        return { screenshot, window: null };
    }
    commitPreparedRegionCapture(result) {
        if (!this.pendingRegionCaptureResolve) {
            this.resetRegionCapture();
            return;
        }
        this.pendingRegionCaptureResolve(result);
        this.resetRegionCapture();
    }
    cancelRegionCapture() {
        if (this.pendingRegionCaptureResolve) {
            this.pendingRegionCaptureResolve(null);
        }
        this.resetRegionCapture();
    }
    async getRegionWindowCapture(point) {
        const regionBounds = this.options.overlay.getOverlayBounds();
        if (!regionBounds)
            return null;
        const dipX = regionBounds.x + point.x;
        const dipY = regionBounds.y + point.y;
        const { scaleFactor, x: screenX, y: screenY, } = this.toNativeScreenPoint({ x: dipX, y: dipY });
        const capture = await captureWindowScreenshot(screenX, screenY, {
            excludePids: [process.pid],
            excludeTitlePrefixes: STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES,
        });
        if (!capture)
            return null;
        const { bounds } = capture.windowInfo;
        const result = {
            screenshot: capture.screenshot,
            window: toChatContextWindow(capture.windowInfo),
        };
        return {
            bounds: {
                x: Math.round(bounds.x / scaleFactor) - regionBounds.x,
                y: Math.round(bounds.y / scaleFactor) - regionBounds.y,
                width: Math.round(bounds.width / scaleFactor),
                height: Math.round(bounds.height / scaleFactor),
            },
            thumbnail: capture.screenshot.dataUrl,
            result,
        };
    }
    async handleRegionClick(point) {
        if (!this.pendingRegionCaptureResolve) {
            this.resetRegionCapture();
            return;
        }
        const resolve = this.pendingRegionCaptureResolve;
        let capture = null;
        try {
            capture = await this.withCaptureContext(async () => {
                const capturePoint = this.toScreenPoint(point);
                return captureWindowScreenshot(capturePoint.x, capturePoint.y, {
                    excludePids: [process.pid],
                    excludeTitlePrefixes: STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES,
                });
            });
        }
        catch (error) {
            console.debug('[capture] window capture at point failed:', error.message);
        }
        resolve(capture?.screenshot
            ? { screenshot: capture.screenshot, window: toChatContextWindow(capture.windowInfo) }
            : { screenshot: null, window: null });
        this.resetRegionCapture();
    }
    async captureScreenshot(point) {
        const display = this.getDisplayForPoint(point);
        const cursorDip = point ?? screen.getCursorScreenPoint();
        const capturePoint = this.toNativeScreenPoint(cursorDip);
        return this.withCaptureContext(async () => {
            const windowCapture = await captureWindowScreenshot(capturePoint.x, capturePoint.y, {
                excludePids: [process.pid],
                excludeTitlePrefixes: STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES,
            });
            if (windowCapture?.screenshot) {
                return windowCapture.screenshot;
            }
            return this.captureDisplayScreenshot(display);
        });
    }
}
