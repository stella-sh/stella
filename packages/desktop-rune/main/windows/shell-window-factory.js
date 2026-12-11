import { getSourceUrl } from '@stella/node-shared/renderer/window-url.js';
import fs from 'fs';
import path from 'path';
import { loadWindow } from './window-load.js';
const shouldOpenDevTools = process.env.STELLA_OPEN_DEVTOOLS === '1';
const loadShellMainWindow = (window, options) => {
    loadWindow(window, { mode: options.mode });
};
export const attachShellWindow = (window, options) => {
    options.setupExternalLinkHandlers(window);
    window.webContents.on('did-start-loading', () => {
        options.onDidStartLoading?.();
    });
    window.webContents.on('did-finish-load', () => {
        options.onDidFinishLoad?.();
    });
    window.webContents.on('render-process-gone', (_event, details) => {
        options.onRenderProcessGone?.(details, window);
    });
    window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        options.onDidFailLoad?.({
            errorCode,
            errorDescription,
            validatedURL,
            isMainFrame,
        }, window);
    });
    window.on('unresponsive', () => {
        options.onUnresponsive?.(window);
    });
    window.on('responsive', () => {
        options.onResponsive?.(window);
    });
    window.on('closed', () => {
        options.onClosed?.(window);
    });
    return window;
};
export const createShellWindow = (options) => {
    const window = options.createWindow();
    if (shouldOpenDevTools) {
        window.webContents.openDevTools();
    }
    attachShellWindow(window, options);
    loadShellMainWindow(window, options);
    return window;
};
export const reloadShellMainWindow = (window, options) => {
    if (!window || window.isDestroyed()) {
        return;
    }
    // Showing the app already: reload it, which starts the UI over (host/app.tsx onReload). Loading
    // the same URL again only counts as a navigation, which leaves a stuck UI as it was.
    if (window.webContents.getURL() === getSourceUrl(options.mode)) {
        window.webContents.reload();
        return;
    }
    loadShellMainWindow(window, options);
};
const RECOVERY_HTML = path.join(import.meta.dirname, '..', 'recovery.html');
const resolveRecoveryHtmlPath = () => {
    try {
        if (fs.statSync(RECOVERY_HTML).isFile()) {
            return RECOVERY_HTML;
        }
    }
    catch {}
    return null;
};
/**
 * Loads the recovery surface into a window. Reads `recovery.html` from disk
 * and serves it via a `data:` URL so we never have to do a `file://`
 * navigation from an `http://` (dev) origin — Chromium blocks that as
 * "Not allowed to load local resource".
 */
const recoverySurfaceUrls = new WeakMap();
export const isShellRecoverySurface = (event) => {
    const sender = event?.sender;
    const frame = event?.senderFrame;
    if (!sender || !frame || frame !== sender.mainFrame)
        return false;
    const url = recoverySurfaceUrls.get(sender);
    return Boolean(url) && frame.url === url;
};
export const loadShellRecoveryPage = (window) => {
    if (!window || window.isDestroyed()) {
        return;
    }
    const recoveryPath = resolveRecoveryHtmlPath();
    if (!recoveryPath) {
        console.error('[recovery] Could not locate', RECOVERY_HTML);
        return;
    }
    try {
        const html = fs.readFileSync(recoveryPath, 'utf-8');
        const dataUrl = `data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf-8').toString('base64')}`;
        recoverySurfaceUrls.set(window.webContents, dataUrl);
        void window.loadURL(dataUrl);
    }
    catch (error) {
        console.error('[recovery] Failed to load recovery surface:', error);
    }
};
