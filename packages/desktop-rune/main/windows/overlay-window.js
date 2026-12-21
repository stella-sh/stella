import { BrowserWindow, screen } from '../../host/platform/index.ts';
import { loadWindow } from './window-load.js';
import { STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES, getWindowInfoAtPoint, } from '../window-capture.js';
import {
  liveControlChanged,
  overlayEndRegionCapture,
  overlayStartRegionCapture,
  overlayWindowHighlight,
  showStellaInk,
  showStellaOverlayState,
  showStellaStopRecorder,
} from "../api/events.js";
const getAllDisplaysBounds = () => {
    const displays = screen.getAllDisplays();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const d of displays) {
        minX = Math.min(minX, d.bounds.x);
        minY = Math.min(minY, d.bounds.y);
        maxX = Math.max(maxX, d.bounds.x + d.bounds.width);
        maxY = Math.max(maxY, d.bounds.y + d.bounds.height);
    }
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
};
class OverlayWindow {
    options;
    window = null;
    displayListenersRegistered = false;
    respanHandler = null;
    ready = false;
    destroyed = false;
    overlayOrigin = { x: 0, y: 0 };
    reloadTimer = null;
    concealOnWarmPresent = false;
    constructor(options) {
        this.options = options;
    }
    getWindow() {
        return this.window;
    }
    getOverlayOrigin() {
        return this.overlayOrigin;
    }
    refreshOverlayOriginFromContentBounds() {
        if (!this.window || this.window.isDestroyed())
            return;
        const cb = this.window.getContentBounds();
        this.overlayOrigin = { x: cb.x, y: cb.y };
    }
    isReady() {
        return this.ready;
    }
    isDestroyed() {
        return this.destroyed;
    }
    async ensureReady(timeoutMs = 1_500) {
        const win = this.create();
        if (!win || win.isDestroyed()) {
            return false;
        }
        if (this.ready) {
            return true;
        }
        return await new Promise((resolve) => {
            let settled = false;
            const finish = (value) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                win.removeListener('ready-to-show', handleReady);
                win.removeListener('closed', handleClosed);
                win.webContents.removeListener('did-finish-load', handleReady);
                resolve(value);
            };
            const handleReady = () => {
                this.ready = true;
                finish(true);
            };
            const handleClosed = () => finish(false);
            const timer = setTimeout(() => finish(this.ready), timeoutMs);
            win.once('ready-to-show', handleReady);
            win.once('closed', handleClosed);
            win.webContents.once('did-finish-load', handleReady);
        });
    }
    adopt(window) {
        if (this.destroyed || !window || window.isDestroyed()) return null;
        this.window = window;
        this.ready = true;
        this.refreshOverlayOriginFromContentBounds();
        this.options.setupExternalLinkHandlers(window);
        window.webContents.on('render-process-gone', (_event, details) => {
            this.handleRenderProcessGone(details);
        });
        window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
            if (!isMainFrame || errorCode === -3) return;
            console.error('Overlay failed to load:', errorCode, errorDescription, validatedURL);
            this.scheduleReload();
        });
        window.on('closed', () => {
            this.window = null;
            this.ready = false;
            this.concealOnWarmPresent = false;
            this.clearReloadTimer();
        });
        window.on('close', (e) => {
            if (this.options.isQuitting?.()) return;
            e.preventDefault();
        });
        if (!this.displayListenersRegistered) {
            this.displayListenersRegistered = true;
            this.respanHandler = () => this.respanDisplays();
            screen.on('display-added', this.respanHandler);
            screen.on('display-removed', this.respanHandler);
            screen.on('display-metrics-changed', this.respanHandler);
        }
        return window;
    }
    detachForSwap() {
        this.clearReloadTimer();
        if (this.respanHandler) {
            screen.removeListener('display-added', this.respanHandler);
            screen.removeListener('display-removed', this.respanHandler);
            screen.removeListener('display-metrics-changed', this.respanHandler);
            this.respanHandler = null;
            this.displayListenersRegistered = false;
        }
        this.window = null;
        this.ready = false;
    }
    create() {
        if (this.destroyed)
            return null;
        if (this.window && !this.window.isDestroyed()) {
            return this.window;
        }
        const bounds = getAllDisplaysBounds();
        this.overlayOrigin = { x: bounds.x, y: bounds.y };
        this.window = new BrowserWindow({
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height,
            ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
            frame: false,
            transparent: true,
            resizable: false,
            skipTaskbar: true,
            title: STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES[0],
            focusable: false,
            show: false,
            backgroundColor: '#00000000',
            webPreferences: { partition: this.options.sessionPartition },
        });
        this.window.setTitle(STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES[0]);
        this.window.setAlwaysOnTop(true);
        // The overlay is a transparent, screen-spanning utility layer (region
        // capture, screen guide, and window highlights). It
        // must never show up in Stella's own screen captures — otherwise a capture
        // taken while the overlay is up records the overlay window itself. On
        // Windows the region-capture suspend (`fadeOut`) races DWM compositing, so
        // the overlay could still bleed into the grab. `setContentProtection`
        // (WDA_EXCLUDEFROMCAPTURE on Windows 10 2004+, NSWindowSharingNone on
        // macOS) excludes it from every capture path regardless of timing, while
        // leaving it fully visible to the user.
        this.window.setContentProtection(true);
        this.options.setupExternalLinkHandlers(this.window);
        this.window.setIgnoreMouseEvents(true, { forward: true });
        this.window.once('ready-to-show', () => {
            this.ready = true;
            if (this.window && !this.window.isDestroyed()) {
                this.respanDisplays();
                this.window.setOpacity(0);
                if (process.platform !== 'darwin') {
                    this.window.showInactive();
                    if (this.concealOnWarmPresent) {
                        this.concealOnWarmPresent = false;
                        this.window.hide();
                    }
                }
                this.window.setIgnoreMouseEvents(true, { forward: true });
            }
        });
        this.window.webContents.once('did-finish-load', () => {
            this.ready = true;
        });
        this.window.webContents.on('render-process-gone', (_event, details) => {
            this.handleRenderProcessGone(details);
        });
        this.window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
            if (!isMainFrame || errorCode === -3) {
                return;
            }
            console.error('Overlay failed to load:', errorCode, errorDescription, validatedURL);
            this.scheduleReload();
        });
        loadWindow(this.window, { mode: 'overlay' });
        this.window.on('closed', () => {
            this.window = null;
            this.ready = false;
            this.concealOnWarmPresent = false;
            this.clearReloadTimer();
        });
        this.window.on('close', (e) => {
            if (this.options.isQuitting?.())
                return;
            e.preventDefault();
        });
        if (!this.displayListenersRegistered) {
            this.displayListenersRegistered = true;
            this.respanHandler = () => this.respanDisplays();
            screen.on('display-added', this.respanHandler);
            screen.on('display-removed', this.respanHandler);
            screen.on('display-metrics-changed', this.respanHandler);
        }
        return this.window;
    }
    respanDisplays() {
        if (!this.window)
            return;
        const bounds = getAllDisplaysBounds();
        this.overlayOrigin = { x: bounds.x, y: bounds.y };
        this.window.setBounds(bounds);
    }
    show(options) {
        if (!this.window || !this.ready)
            return;
        this.concealOnWarmPresent = false;
        if (!this.window.isVisible()) {
            this.respanDisplays();
            if (options?.inactive) {
                this.window.showInactive();
            }
            else {
                this.window.show();
            }
        }
        // Re-read the actual content origin after showing so overlay-local
        // coordinates stay correct. macOS can silently reposition windows
        // (for example around the menu bar or notch), which otherwise leaves
        // first-open surfaces slightly offset from the cursor.
        this.refreshOverlayOriginFromContentBounds();
        // Use 0.99 instead of 1 so Chrome's occlusion tracker doesn't consider
        // this window as fully opaque (alpha < 255 = not occluding). Without this,
        // Chrome stops rendering video when the overlay becomes visible.
        this.window.setOpacity(0.99);
        // Showing a hidden BrowserWindow can reset mouse-event policy on some
        // Electron/macOS paths. Keep passive overlay surfaces click-through
        // unless their renderer explicitly claims interactivity.
        if (!options?.focus) {
            this.window.setIgnoreMouseEvents(true, { forward: true });
            this.window.setFocusable(false);
        }
        if (options?.focus) {
            this.window.focus();
        }
    }
    /**
     * Fade the overlay out and drop it from the compositor when idle.
     *
     * Setting opacity to 0 alone leaves a transparent, screen-spanning,
     * always-on-top layered window resident in the composition tree. On
     * Windows that is a virtual-desktop-sized WS_EX_LAYERED per-pixel-alpha
     * surface the DWM keeps compositing for the entire session even though
     * nothing is drawn. Hiding the window (which macOS already did) removes it
     * entirely; the `show()` / `showInactive()` paths re-materialize it and
     * ramp opacity back up the next time a surface becomes active. The window
     * is hidden, not destroyed, so the next summon is still instant.
     */
    fadeOut() {
        if (!this.window || !this.ready)
            return;
        this.window.setIgnoreMouseEvents(true, { forward: true });
        this.window.setFocusable(false);
        this.window.setOpacity(0);
        this.window.hide();
    }
    /**
     * Drop a warm-only window from the compositor on Windows/Linux. The
     * startup warm can resolve via did-finish-load before ready-to-show has
     * presented the window — hiding right away would be undone by the
     * showInactive() in that handler — so when the present hasn't happened
     * yet, defer the hide to it instead.
     */
    concealAfterWarm() {
        if (!this.window || this.window.isDestroyed())
            return;
        if (this.window.isVisible()) {
            this.fadeOut();
            return;
        }
        this.concealOnWarmPresent = true;
    }
    setIgnoreMouseEvents(ignore) {
        if (!this.window)
            return;
        if (ignore) {
            this.window.setIgnoreMouseEvents(true, { forward: true });
        }
        else {
            this.window.setIgnoreMouseEvents(false);
        }
    }
    setFocusable(focusable) {
        if (!this.window)
            return;
        this.window.setFocusable(focusable);
        if (!focusable)
            this.window.blur();
    }
    /**
     * @template P
     * @param {import("../../host/platform/ui-events.ts").UiEvent<P>} event
     * @param {import("../../host/platform/ui-events.ts").PayloadArgs<P>} payload
     */
    send(event, ...payload) {
        const contents = this.window?.webContents;
        if (contents) event.send(contents, ...payload);
    }
    handleRenderProcessGone(details) {
        console.error('Overlay renderer process gone:', details.reason);
        this.scheduleReload();
    }
    scheduleReload(delayMs = 250) {
        if (this.reloadTimer) {
            return;
        }
        this.ready = false;
        this.reloadTimer = setTimeout(() => {
            this.reloadTimer = null;
            if (!this.window || this.window.isDestroyed()) {
                return;
            }
            loadWindow(this.window, { mode: 'overlay' });
        }, delayMs);
    }
    clearReloadTimer() {
        if (!this.reloadTimer) {
            return;
        }
        clearTimeout(this.reloadTimer);
        this.reloadTimer = null;
    }
    reclaimForIdle() {
        if (this.destroyed)
            return;
        this.clearReloadTimer();
        if (this.window) {
            this.window.removeAllListeners('close');
            if (!this.window.isDestroyed()) {
                this.window.destroy();
            }
            this.window = null;
        }
        this.ready = false;
    }
    destroy() {
        if (this.destroyed)
            return;
        this.destroyed = true;
        this.clearReloadTimer();
        if (this.respanHandler) {
            screen.removeListener('display-added', this.respanHandler);
            screen.removeListener('display-removed', this.respanHandler);
            screen.removeListener('display-metrics-changed', this.respanHandler);
            this.respanHandler = null;
            this.displayListenersRegistered = false;
        }
        if (this.window) {
            this.window.removeAllListeners('close');
            if (!this.window.isDestroyed()) {
                this.window.destroy();
            }
            this.window = null;
        }
        this.ready = false;
    }
}
const OVERLAY_IDLE_DESTROY_DELAY_MS = 5 * 60 * 1000;
export class OverlayWindowController {
    overlayWindow;
    destroyed = false;
    activeRegionCapture = false;
    activeWindowHighlight = false;
    activeShowStella = false;
    activeLive = false;
    windowHighlightRequestId = 0;
    idleDestroyTimer = null;
    handleOverlaySetInteractive = (interactive) => {
        if (this.activeRegionCapture && !interactive) {
            return;
        }
        this.overlayWindow.setIgnoreMouseEvents(!interactive);
    };
    handleOverlayHideWindowHighlight = () => {
        this.windowHighlightRequestId += 1;
        this.clearWindowHighlight();
    };
    handleOverlayPreviewWindowHighlightAtPoint = (point) => {
        const origin = this.overlayWindow.getOverlayOrigin();
        this.previewWindowHighlightAtScreenPoint({
            x: Math.round(point.x + origin.x),
            y: Math.round(point.y + origin.y),
        });
    };
    previewWindowHighlightAtScreenPoint(screenPoint) {
        if (!this.activeRegionCapture)
            return;
        const requestId = ++this.windowHighlightRequestId;
        void getWindowInfoAtPoint(screenPoint.x, screenPoint.y, {
            excludePids: [process.pid],
            excludeTitlePrefixes: STELLA_CAPTURE_EXCLUDED_TITLE_PREFIXES,
        }).then((info) => {
            if (requestId !== this.windowHighlightRequestId)
                return;
            void this.setWindowHighlight(info?.bounds ?? null, 'default');
        });
    }
    constructor(options) {
        this.overlayWindow = new OverlayWindow(options);
    }
    getWindow() {
        return this.overlayWindow.getWindow();
    }
    getOverlayOrigin() {
        return this.overlayWindow.getOverlayOrigin();
    }
    create() {
        return this.overlayWindow.create();
    }
    async warmForStartup(timeoutMs) {
        const warmed = await this.ensureReady(timeoutMs);
        if (warmed && process.platform !== 'darwin' && !this.isAnyActive) {
            this.overlayWindow.concealAfterWarm();
        }
        return warmed;
    }
    async ensureReady(timeoutMs) {
        this.cancelIdleDestroy();
        return this.overlayWindow.ensureReady(timeoutMs);
    }
    cancelIdleDestroy() {
        if (!this.idleDestroyTimer) {
            return;
        }
        clearTimeout(this.idleDestroyTimer);
        this.idleDestroyTimer = null;
    }
    scheduleIdleDestroy() {
        this.cancelIdleDestroy();
        this.idleDestroyTimer = setTimeout(() => {
            this.idleDestroyTimer = null;
            if (this.isAnyActive) {
                return;
            }
            this.overlayWindow.reclaimForIdle();
        }, OVERLAY_IDLE_DESTROY_DELAY_MS);
    }
    get isAnyActive() {
        return (this.activeRegionCapture ||
            this.activeWindowHighlight ||
            this.activeShowStella ||
            this.activeLive);
    }
    async setWindowHighlight(bounds, tone = 'default') {
        if (!bounds) {
            this.clearWindowHighlight();
            return;
        }
        this.activeWindowHighlight = true;
        const reqId = this.windowHighlightRequestId;
        if (!(await this.ensureReady()))
            return;
        if (reqId !== this.windowHighlightRequestId || !this.activeWindowHighlight)
            return;
        this.overlayWindow.show({ inactive: true });
        if (this.activeRegionCapture) {
            this.overlayWindow.setFocusable(true);
            this.overlayWindow.setIgnoreMouseEvents(false);
        }
        else {
            this.overlayWindow.setIgnoreMouseEvents(true);
            this.overlayWindow.setFocusable(false);
        }
        const origin = this.overlayWindow.getOverlayOrigin();
        this.overlayWindow.send(overlayWindowHighlight, {
            x: bounds.x - origin.x,
            y: bounds.y - origin.y,
            width: bounds.width,
            height: bounds.height,
            tone,
        });
    }
    clearWindowHighlight() {
        this.activeWindowHighlight = false;
        this.overlayWindow.send(overlayWindowHighlight, null);
        this.hideOverlayIfIdle();
    }
    hideOverlayIfIdle() {
        if (this.isAnyActive)
            return;
        this.overlayWindow.fadeOut();
        this.scheduleIdleDestroy();
    }
    async showSurface(options) {
        options.setActive();
        if (!(await this.ensureReady()))
            return;
        if (options.focusable !== undefined) {
            this.overlayWindow.setFocusable(options.focusable);
        }
        if (options.sendBeforeShow) {
            this.overlayWindow.send(options.event, options.payload);
        }
        this.overlayWindow.show(options.showOptions);
        if (options.interactive !== undefined) {
            this.overlayWindow.setIgnoreMouseEvents(!options.interactive);
        }
        if (!options.sendBeforeShow) {
            this.overlayWindow.send(options.event, options.payload);
        }
    }
    hideSurface(options) {
        options.setInactive();
        if (options.restoreIgnoreMouseEvents && !this.isAnyActive) {
            this.overlayWindow.setIgnoreMouseEvents(true);
        }
        if (options.focusable !== undefined) {
            this.overlayWindow.setFocusable(options.focusable);
        }
        this.overlayWindow.send(options.event, options.payload);
        this.hideOverlayIfIdle();
    }
    async startRegionCapture() {
        await this.showSurface({
            setActive: () => {
                this.activeRegionCapture = true;
            },
            event: overlayStartRegionCapture,
            payload: { mode: 'capture' },
            showOptions: { focus: true },
            interactive: true,
            focusable: true,
        });
        this.previewWindowHighlightAtScreenPoint(screen.getCursorScreenPoint());
    }
    suspendRegionCaptureForScreenshot() {
        if (!this.activeRegionCapture)
            return;
        this.overlayWindow.fadeOut();
    }
    restoreRegionCaptureAfterScreenshot() {
        if (!this.activeRegionCapture)
            return;
        this.overlayWindow.setFocusable(true);
        this.overlayWindow.show({ focus: true });
        this.overlayWindow.setIgnoreMouseEvents(false);
    }
    endRegionCapture() {
        this.windowHighlightRequestId += 1;
        this.clearWindowHighlight();
        this.hideSurface({
            setInactive: () => {
                this.activeRegionCapture = false;
            },
            event: overlayEndRegionCapture,
            restoreIgnoreMouseEvents: true,
            focusable: false,
        });
    }
    async startShowStella(state) {
        const local = () => {
            const origin = this.overlayWindow.getOverlayOrigin();
            return {
                ...state,
                display: {
                    ...state.display,
                    x: state.display.x - origin.x,
                    y: state.display.y - origin.y,
                },
            };
        };
        const before = local();
        await this.showSurface({
            setActive: () => {
                this.activeShowStella = true;
            },
            event: showStellaOverlayState,
            payload: before,
            sendBeforeShow: true,
            showOptions: { inactive: true },
            interactive: false,
            focusable: false,
        });
        // macOS can move the window off the menu bar as it shows.
        const after = local();
        if (after.display.x !== before.display.x || after.display.y !== before.display.y) {
            this.overlayWindow.send(showStellaOverlayState, after);
        }
        return this.overlayWindow.isReady();
    }
    sendShowStellaInk(ink) {
        if (this.activeShowStella)
            this.overlayWindow.send(showStellaInk, ink);
    }
    setShowStellaFocusable(focusable) {
        if (this.activeShowStella)
            this.overlayWindow.setFocusable(focusable);
    }
    stopShowStellaRecorder(captureId) {
        this.overlayWindow.send(showStellaStopRecorder, { captureId });
    }
    showStellaFinishing(captureId) {
        this.overlayWindow.send(showStellaOverlayState, { phase: 'finishing', captureId });
    }
    endShowStella() {
        if (!this.activeShowStella)
            return;
        this.hideSurface({
            setInactive: () => {
                this.activeShowStella = false;
            },
            event: showStellaOverlayState,
            payload: { phase: 'idle' },
            restoreIgnoreMouseEvents: true,
            focusable: false,
        });
    }
    /** Live control's pointer, words and drawings: always click-through. */
    async startLive() {
        this.activeLive = true;
        if (!(await this.ensureReady()) || !this.activeLive) return;
        this.overlayWindow.show({ inactive: true });
        this.overlayWindow.setIgnoreMouseEvents(true);
    }
    sendLive(state) {
        this.overlayWindow.send(liveControlChanged, state);
    }
    endLive() {
        if (!this.activeLive) return;
        this.activeLive = false;
        this.hideOverlayIfIdle();
    }
    getWebContents() {
        return this.overlayWindow.getWindow()?.webContents ?? null;
    }
    /**
     * @template P
     * @param {import("../../host/platform/ui-events.ts").UiEvent<P>} event
     * @param {import("../../host/platform/ui-events.ts").PayloadArgs<P>} payload
     */
    send(event, ...payload) {
        this.overlayWindow.send(event, ...payload);
    }
    isLive() {
        return !this.destroyed;
    }
    adopt(window) {
        return this.overlayWindow.adopt(window);
    }
    detachForSwap() {
        this.cancelIdleDestroy();
        this.overlayWindow.detachForSwap();
    }
    destroy() {
        if (this.destroyed)
            return;
        this.destroyed = true;
        this.cancelIdleDestroy();
        this.overlayWindow.destroy();
    }
}
