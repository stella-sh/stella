import { attachShellWindow, createShellWindow, loadShellRecoveryPage, reloadShellMainWindow, } from './shell-window-factory.js';
export class ShellWindowController {
    options;
    config;
    window = null;
    constructor(options, config) {
        this.options = options;
        this.config = config;
    }
    getWindow() {
        return this.window;
    }
    adopt(window) {
        if (!window || window.isDestroyed()) {
            return null;
        }
        attachShellWindow(window, {
            mode: this.config.mode,
            setupExternalLinkHandlers: this.options.setupExternalLinkHandlers,
            onDidStartLoading: this.options.onDidStartLoading,
            onDidFinishLoad: this.options.onDidFinishLoad,
            onRenderProcessGone: this.options.onRenderProcessGone,
            onDidFailLoad: this.options.onDidFailLoad,
            onUnresponsive: this.options.onUnresponsive,
            onResponsive: this.options.onResponsive,
            onClosed: () => {
                this.window = null;
                this.options.onClosed?.();
            },
        });
        this.window = window;
        return window;
    }
    create(createOptions) {
        if (this.window && !this.window.isDestroyed()) {
            return this.window;
        }
        const window = createShellWindow({
            mode: this.config.mode,
            createWindow: () => this.config.createWindow(createOptions),
            setupExternalLinkHandlers: this.options.setupExternalLinkHandlers,
            onDidStartLoading: this.options.onDidStartLoading,
            onDidFinishLoad: this.options.onDidFinishLoad,
            onRenderProcessGone: this.options.onRenderProcessGone,
            onDidFailLoad: this.options.onDidFailLoad,
            onUnresponsive: this.options.onUnresponsive,
            onResponsive: this.options.onResponsive,
            onClosed: () => {
                this.window = null;
                this.options.onClosed?.();
            },
        });
        this.config.afterCreate?.(window);
        this.window = window;
        return window;
    }
    loadRecoveryPage() {
        loadShellRecoveryPage(this.window);
    }
    reloadMainWindow() {
        reloadShellMainWindow(this.window, {
            mode: this.config.mode,
        });
    }
    destroy() {
        if (!this.window || this.window.isDestroyed()) {
            return;
        }
        this.window.destroy();
    }
}
