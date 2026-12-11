import { steadyNow } from '@stella/contracts/server-clock';
import { app, BrowserWindow } from '../../host/platform/index.ts';
import { FullWindowController } from './full-window.js';
import { getMainLogger } from '../observability/main-logger.js';
import { RendererHealthMonitor } from '../observability/renderer-health.js';
const TRANSIENT_NET_ERROR_CODES = new Set([
    -3, -7, -21, -100, -101, -102, -103, -104, -105, -106, -118,
]);
const isTransientNetError = (errorCode) => TRANSIENT_NET_ERROR_CODES.has(errorCode);
const shouldRecoverFromDidFailLoad = (details) => {
    if (!details.isMainFrame)
        return false;
    if (details.validatedURL.includes('recovery.html'))
        return false;
    if (isTransientNetError(details.errorCode))
        return false;
    return true;
};
const TRANSIENT_RELOAD_MAX_ATTEMPTS = 4;
const TRANSIENT_RELOAD_BASE_DELAY_MS = 350;
const RELOAD_RETRY_RESET_MS = 5_000;
const UNRESPONSIVE_RECOVERY_THRESHOLD_MS = 10_000;
const RENDERER_AUTO_RELOAD_MAX = 2;
const RENDERER_AUTO_RELOAD_WINDOW_MS = 5 * 60_000;
const RENDERER_AUTO_RELOAD_DELAY_MS = 500;
// A window that never paints still comes up after this, so a stuck page can be seen and closed.
const FIRST_PAINT_SHOW_DEADLINE_MS = 15_000;
export class WindowManager {
    options;
    fullWindowController;
    observedWindows = new WeakSet();
    paintedWindows = new WeakSet();
    // What was asked of a window before its page painted: the strongest ask wins once it has.
    pendingPresentation = new Map();
    /** A held focused presentation's activation token, used when the window is revealed. */
    pendingActivation = new Map();
    transientReloadState = null;
    unresponsiveTimer = null;
    rendererExits = [];
    rendererHealth;
    constructor(options) {
        this.options = options;
        this.rendererHealth = new RendererHealthMonitor(() => ({
            focused: this.isWindowFocused(),
            visible: this.isWindowVisible(),
        }));
        this.fullWindowController = new FullWindowController({
            sessionPartition: options.sessionPartition,
            setupExternalLinkHandlers: (window) => options.externalLinkService.setupExternalLinkHandlers(window),
            onDidFinishLoad: () => {
                this.resetTransientReloadStateOnSuccess();
            },
            onRenderProcessGone: (details) => {
                console.error('Renderer process gone:', details.reason);
                this.cancelUnresponsiveWatchdog();
                this.handleRendererGone(details);
            },
            onDidFailLoad: (details) => {
                if (this.handleTransientReload(details)) {
                    return;
                }
                if (!shouldRecoverFromDidFailLoad(details)) {
                    return;
                }
                console.error('Renderer failed to load:', details.errorCode, details.errorDescription, details.validatedURL);
                this.fullWindowController.loadRecoveryPage();
            },
            onUnresponsive: () => {
                this.armUnresponsiveWatchdog();
            },
            onResponsive: () => {
                this.cancelUnresponsiveWatchdog();
            },
            onClosed: () => {
                this.cancelTransientReload();
                this.cancelUnresponsiveWatchdog();
            },
        });
    }
    handleTransientReload(details) {
        if (!details.isMainFrame || !isTransientNetError(details.errorCode)) {
            return false;
        }
        if (details.validatedURL.includes('recovery.html'))
            return false;
        if (details.errorCode === -3)
            return true;
        const now = steadyNow();
        const previous = this.transientReloadState;
        const attemptsSoFar = previous && now - previous.lastFailureAtMs < RELOAD_RETRY_RESET_MS
            ? previous.attempts
            : 0;
        const nextAttempt = attemptsSoFar + 1;
        if (nextAttempt > TRANSIENT_RELOAD_MAX_ATTEMPTS) {
            this.cancelTransientReload();
            return false;
        }
        if (previous?.scheduledTimer) {
            clearTimeout(previous.scheduledTimer);
        }
        const delayMs = TRANSIENT_RELOAD_BASE_DELAY_MS * nextAttempt;
        console.warn(`[reload] full transient ${details.errorCode} on ${details.validatedURL}; retry ${nextAttempt}/${TRANSIENT_RELOAD_MAX_ATTEMPTS} in ${delayMs}ms`);
        const scheduledTimer = setTimeout(() => {
            if (this.transientReloadState) {
                this.transientReloadState.scheduledTimer = null;
            }
            this.fullWindowController.reloadMainWindow();
        }, delayMs);
        this.transientReloadState = {
            attempts: nextAttempt,
            lastFailureAtMs: now,
            scheduledTimer,
        };
        return true;
    }
    resetTransientReloadStateOnSuccess() {
        if (this.transientReloadState?.scheduledTimer) {
            clearTimeout(this.transientReloadState.scheduledTimer);
        }
        this.transientReloadState = null;
    }
    cancelTransientReload() {
        if (this.transientReloadState?.scheduledTimer) {
            clearTimeout(this.transientReloadState.scheduledTimer);
        }
        this.transientReloadState = null;
    }
    armUnresponsiveWatchdog() {
        if (this.unresponsiveTimer)
            return;
        console.warn(`[unresponsive] renderer stopped responding; recovering in ${UNRESPONSIVE_RECOVERY_THRESHOLD_MS}ms if it doesn't recover`);
        getMainLogger()?.error('main.renderer-unresponsive', {
            mode: 'full',
            recoverInMs: UNRESPONSIVE_RECOVERY_THRESHOLD_MS,
        });
        this.unresponsiveTimer = setTimeout(() => {
            this.unresponsiveTimer = null;
            console.error(`[unresponsive] renderer still unresponsive after ${UNRESPONSIVE_RECOVERY_THRESHOLD_MS}ms; forcing recovery surface`);
            getMainLogger()?.error('main.renderer-recovery-forced', {
                mode: 'full',
                afterMs: UNRESPONSIVE_RECOVERY_THRESHOLD_MS,
            });
            this.fullWindowController.loadRecoveryPage();
        }, UNRESPONSIVE_RECOVERY_THRESHOLD_MS);
    }
    handleRendererGone(details) {
        const health = this.rendererHealth.snapshot();
        this.rendererHealth.resetProbe();
        if (this.options.isQuitting?.())
            return;
        const now = steadyNow();
        this.rendererExits = this.rendererExits.filter((at) => now - at < RENDERER_AUTO_RELOAD_WINDOW_MS);
        this.rendererExits.push(now);
        const reload = details.reason !== 'launch-failed' &&
            details.reason !== 'integrity-failure' &&
            this.rendererExits.length <= RENDERER_AUTO_RELOAD_MAX;
        getMainLogger()?.error('main.renderer-gone', {
            mode: 'full',
            reason: details.reason,
            exitCode: details.exitCode,
            recovery: reload ? 'reload' : 'recovery-page',
            exitsLast5m: this.rendererExits.length,
            ...health,
        });
        if (!reload) {
            this.fullWindowController.loadRecoveryPage();
            return;
        }
        setTimeout(() => {
            const window = this.getFullWindow();
            if (!window || window.isDestroyed())
                return;
            console.warn(`[recovery] renderer ${details.reason}; loading a fresh one`);
            this.fullWindowController.reloadMainWindow();
        }, RENDERER_AUTO_RELOAD_DELAY_MS);
    }
    cancelUnresponsiveWatchdog() {
        if (!this.unresponsiveTimer)
            return;
        clearTimeout(this.unresponsiveTimer);
        this.unresponsiveTimer = null;
    }
    adoptFullWindow(window) {
        const adopted = this.fullWindowController.adopt(window);
        if (!adopted) return null;
        this.paintedWindows.add(adopted);
        this.observeFullWindow(adopted);
        this.rendererHealth.attach(adopted.webContents);
        return adopted;
    }
    dispose() {
        this.cancelTransientReload();
        this.cancelUnresponsiveWatchdog();
        this.pendingPresentation.clear();
        this.pendingActivation.clear();
    }
    createFullWindow(createOptions) {
        const window = this.fullWindowController.create(createOptions);
        this.awaitFirstPaint(window);
        this.observeFullWindow(window);
        this.rendererHealth.attach(window.webContents);
        return window;
    }
    ensureFullWindow(options) {
        return this.createFullWindow(options);
    }
    createInitialWindows(createOptions) {
        this.createFullWindow(createOptions);
    }
    getFullWindow() {
        return this.fullWindowController.getWindow();
    }
    getAllWindows() {
        return BrowserWindow.getAllWindows();
    }
    isWindowFocused() {
        const window = this.getFullWindow();
        return Boolean(window && !window.isDestroyed() && window.isFocused());
    }
    isWindowVisible() {
        const window = this.getFullWindow();
        return Boolean(window && !window.isDestroyed() && window.isVisible());
    }
    restoreFullSize() {
        this.showWindow();
    }
    hideWindow(window, options) {
        const preserveExternalFocus = options?.preserveExternalFocus ?? false;
        const wasFocused = preserveExternalFocus && window.isFocused();
        if (wasFocused) {
            window.blur();
            window.setFocusable(false);
        }
        window.hide();
        if (wasFocused && !window.isDestroyed()) {
            window.setFocusable(true);
        }
    }
    focusAndRaise(window, options) {
        if (process.platform === 'win32') {
            const alreadyForeground = window.isFocused();
            app.focus({ steal: true });
            window.show();
            window.moveTop();
            if (alreadyForeground) {
                window.focus();
            }
            else {
                window.setAlwaysOnTop(true, 'screen-saver');
                window.focus();
                setTimeout(() => {
                    if (!window.isDestroyed()) {
                        window.setAlwaysOnTop(false);
                    }
                }, 75);
            }
            return;
        }
        app.focus({ steal: true });
        window.show();
        window.focus(options?.activationToken ? { activationToken: options.activationToken } : undefined);
    }
    /**
     * The full window is created hidden and shown only once its page has laid out something
     * (index.html's launch screen, the app, or the recovery page), so the first frame anyone
     * sees is never an empty box, however long the machine takes to load the page.
     */
    awaitFirstPaint(window) {
        if (this.observedWindows.has(window))
            return;
        const painted = (shownWith) => {
            clearTimeout(deadline);
            if (window.isDestroyed() || this.paintedWindows.has(window))
                return;
            this.paintedWindows.add(window);
            getMainLogger()?.process("startup.window-painted", {
                shownWith,
                elapsedMs: Math.round(process.uptime() * 1000),
            });
            const pending = this.pendingPresentation.get(window);
            this.pendingPresentation.delete(window);
            const activation = this.pendingActivation.get(window);
            this.pendingActivation.delete(window);
            if (pending === "focused")
                this.showWindow(activation);
            else if (pending)
                this.showWindowQuietly(pending);
        };
        const deadline = setTimeout(() => painted("deadline"), FIRST_PAINT_SHOW_DEADLINE_MS);
        deadline.unref?.();
        window.once("ready-to-show", () => painted("first-paint"));
        window.once("closed", () => clearTimeout(deadline));
    }
    /** Holds a presentation until the window has painted; true when it was held. */
    holdUntilPainted(window, shown) {
        if (this.paintedWindows.has(window))
            return false;
        const rank = { hidden: 0, minimized: 1, behind: 2, focused: 3 };
        const previous = this.pendingPresentation.get(window);
        if (!previous || rank[shown] > rank[previous])
            this.pendingPresentation.set(window, shown);
        return true;
    }
    /**
     * Closing the full window hides it, on every platform; only quitting destroys it. The UI host
     * draws every window from one realm whose `window.desktop`, live backend views and service
     * events are bound to this window's webContents (host/services/boot.ts), so a destroyed full
     * window would leave the reopened one deaf to them: no running tasks, no live views. Its
     * viewers stay open while it is hidden.
     */
    observeFullWindow(window) {
        if (this.observedWindows.has(window))
            return;
        this.observedWindows.add(window);
        window.on('close', (event) => {
            if (this.options.isQuitting?.())
                return;
            event.preventDefault();
            this.hideWindow(window);
            if (process.platform === 'win32')
                this.options.onMinimizeFullToTray?.();
        });
    }
    showWindowQuietly(shown) {
        const window = this.createFullWindow();
        if (shown === "hidden")
            return;
        if (this.holdUntilPainted(window, shown))
            return;
        window.showInactive();
        if (shown === "minimized")
            window.minimize();
    }
    /** Shows and focuses the full window, creating it when there is none yet; returns it. */
    showWindow(options) {
        const window = this.createFullWindow();
        if (this.holdUntilPainted(window, "focused")) {
            if (options?.activationToken)
                this.pendingActivation.set(window, { activationToken: options.activationToken });
            return window;
        }
        if (window.isMinimized()) {
            window.restore();
        }
        this.focusAndRaise(window, options);
        return window;
    }
    /**
     * The one primary-window restore every reopen goes through: macOS's Dock icon ("activate"),
     * the launcher's "focus" when Stella is opened again, a second instance. Shows the full window
     * (a close only hid it; a visible viewer or panel is never taken for it) and
     * resolves "focused" once the window manager confirmed the focus, "declined" when it didn't
     * within `confirmMs` (Wayland compositors and macOS may refuse a focus; the request then asks
     * for attention instead), "pending" when a rebuilt window hasn't painted yet (it takes focus
     * when revealed), or "none" while quitting or when the window closed meanwhile.
     * `activationToken`: a later launch's, forwarded so the compositor may grant the focus.
     */
    restorePrimary(options = {}) {
        if (this.options.isQuitting?.())
            return Promise.resolve("none");
        const window = this.showWindow(options);
        if (!window || window.isDestroyed())
            return Promise.resolve("none");
        if (window.isFocused())
            return Promise.resolve("focused");
        return new Promise((resolve) => {
            const done = (outcome) => {
                clearTimeout(timer);
                window.off("focus", onFocus);
                window.off("closed", onClosed);
                resolve(outcome);
            };
            const onFocus = () => done("focused");
            const onClosed = () => done("none");
            // A window rebuilt after a close is revealed (with focus) only once it has painted,
            // which can take longer than a launcher waits for its answer: "pending" then.
            const timer = setTimeout(() => done(this.paintedWindows.has(window) ? "declined" : "pending"), options.confirmMs ?? 1000);
            window.once("focus", onFocus);
            window.once("closed", onClosed);
        });
    }
    reloadFullWindow() {
        this.fullWindowController.reloadMainWindow();
    }
    onActivate() {
        // Shows the hidden full window (a close only hides it; see observeFullWindow).
        void this.restorePrimary();
    }
}
