import { app, BrowserWindow, dialog, globalShortcut } from "../../host/platform/index.ts";
import { writeFileSync } from "node:fs";
import { getMainLogger } from "../observability/main-logger.js";
import { t } from "../services/i18n-service.js";
import { shutdownBootstrapRuntime } from "./resets.js";
import { initializeBootstrapApplication } from "./runtime.js";
import { isLauncherPresent, isRelaunching, launcherExitCode, relaunchApp, reportFailed, reportLauncherStartupFailed, } from "../launcher-client.js";
import { failBootstrapReady, markBootstrapReady } from "../../host/services/main-context.ts";
const QUIT_PHASE_DEADLINE_MS = {
    "before-quit": 4_000,
    "will-quit": 2_000,
};
const SLOW_QUIT_PHASE_MS = 1_500;
const SLOW_CLEANUP_MS = 750;
const LISTED_CLEANUP_MS = 20;
const runQuitPhase = async (context, phase) => {
    const startedAt = Date.now();
    const timings = [];
    const phaseRun = context.state.processRuntime
        .runPhase(phase, {
        onCleanupTiming: ({ key, elapsedMs }) => {
            if (elapsedMs >= LISTED_CLEANUP_MS) {
                timings.push(`${key} ${elapsedMs}`);
            }
            if (elapsedMs >= SLOW_CLEANUP_MS) {
                getMainLogger()?.process("main.quit-cleanup-slow", {
                    phase,
                    key,
                    elapsedMs,
                });
            }
        },
    })
        .then(() => false)
        .catch((error) => {
        console.error(`Shutdown cleanup failed for ${phase}:`, error);
        return false;
    });
    const deadlineMs = QUIT_PHASE_DEADLINE_MS[phase];
    const timedOut = await Promise.race([
        phaseRun,
        new Promise((resolve) => {
            const timer = setTimeout(() => resolve(true), deadlineMs);
            timer.unref?.();
        }),
    ]);
    const elapsedMs = Date.now() - startedAt;
    if (timedOut) {
        getMainLogger()?.warn("main.quit-phase-timeout", {
            phase,
            elapsedMs,
            deadlineMs,
        });
    }
    else if (elapsedMs >= SLOW_QUIT_PHASE_MS) {
        getMainLogger()?.process("main.quit-phase-slow", { phase, elapsedMs });
    }
    getMainLogger()?.process("main.quit-phase", {
        phase,
        elapsedMs,
        cleanups: timings.join(" | "),
    });
};
export const initializeBootstrapSingleInstance = (context) => {
    context.services.authService.bindSingleInstanceHandler();
    context.services.authService.bindOpenUrlHandler();
};
export const registerBootstrapLifecycle = (context) => {
    let quitAfterCleanup = false;
    const handleFatalStartupFailure = async (error) => {
        const detail = error instanceof Error
            ? `${error.name}: ${error.message}\n\n${error.stack ?? ""}`
            : String(error);
        console.error("Fatal startup failure:", error);
        if (isLauncherPresent()) {
            reportLauncherStartupFailed(detail);
            reportFailed(detail);
            app.exit(1);
            return;
        }
        try {
            const result = await dialog.showMessageBox({
                type: "error",
                buttons: [
                    t("desktop.dialog.startupFailure.relaunch"),
                    t("desktop.dialog.startupFailure.quit"),
                ],
                defaultId: 0,
                cancelId: 1,
                title: t("desktop.dialog.startupFailure.title"),
                message: t("desktop.dialog.startupFailure.message"),
                detail: t("desktop.dialog.startupFailure.detail", { detail }).slice(0, 12_000),
            });
            if (result.response === 0) {
                relaunchApp();
                return;
            }
            app.quit();
        }
        catch (dialogError) {
            console.error("Failed to show startup failure dialog:", dialogError);
            app.quit();
        }
    };
    context.state.processRuntime.registerCleanup("will-quit", "global-shortcuts", () => {
        globalShortcut.unregisterAll();
    });
    context.state.processRuntime.registerCleanup("will-quit", "local-chat-history-service", async () => {
        await context.services.localChatHistoryService.close();
    });
    context.state.processRuntime.registerCleanup("will-quit", "bootstrap-runtime", async () => {
        await shutdownBootstrapRuntime(context);
    });
    app.on("activate", () => {
        if (context.state.isQuitting) {
            return;
        }
        context.state.windowManager?.onActivate();
    });
    app
        .whenReady()
        .then(async () => {
        if (process.platform === "darwin" && !context.state.handover) {
            app.dock?.show();
        }
        await initializeBootstrapApplication(context);
        markBootstrapReady();
    })
        .catch((error) => {
        if (context.state.handover) {
            failBootstrapReady(error);
            return;
        }
        failBootstrapReady(error);
        void handleFatalStartupFailure(error);
    });
    app.on("window-all-closed", () => {
        app.quit();
    });
    app.on("before-quit", (event) => {
        if (quitAfterCleanup) {
            return;
        }
        const devUserQuitRequestFile = process.env.STELLA_DEV_USER_QUIT_REQUEST_FILE;
        if (devUserQuitRequestFile) {
            try {
                writeFileSync(devUserQuitRequestFile, `${process.pid}\n`, "utf8");
            }
            catch {}
        }
        event.preventDefault();
        context.state.isQuitting = true;
        if (process.platform === "win32" && !isRelaunching()) {
            for (const window of BrowserWindow.getAllWindows())
                window.hide();
        }
        context.services.globalInputHook.dispose();
        void (async () => {
            const startedAt = Date.now();
            await runQuitPhase(context, "before-quit");
            await runQuitPhase(context, "will-quit");
            const elapsedMs = Date.now() - startedAt;
            getMainLogger()?.process("main.quit-cleanup-elapsed", { elapsedMs });
            quitAfterCleanup = true;
            app.exit(launcherExitCode());
        })();
    });
};
