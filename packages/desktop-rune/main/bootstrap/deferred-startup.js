import path from "node:path";
import { getMainLogger } from "../observability/main-logger.js";
import { startupAppPainted } from "../observability/app-paint.js";
import { sweepOrphanedHelpers } from "../services/orphaned-helpers.js";
import { resolveStellaBrowserBinaryPath } from "../utils/stella-browser-paths.js";
import { getCompanionEnabled } from "@stella/node-shared/preferences/local-preferences";
import { noticeLinuxRealtimeLimitOnce } from "../linux-realtime-limit.js";
import { removeEngineTimingLinesOnce } from "../observability/launcher-log-cleanup.js";
const CLI_UPDATERS_START_DELAY_MS = 1_500;
const REALTIME_LIMIT_NOTICE_DELAY_MS = 2_000;
const ORPHANED_HELPERS_DELAY_MS = 3_000;
const LAUNCHER_LOG_CLEANUP_DELAY_MS = 15_000;
const ORPHAN_SWEEP_DONE_SYMBOL = Symbol.for("stella.rune.orphanedHelpersSwept");
const runDeferredStartupTask = async (context, task) => {
    if (task.delayMs) {
        const completed = await context.state.processRuntime.wait(task.delayMs);
        if (!completed) {
            return false;
        }
    }
    if (context.state.isQuitting ||
        context.state.processRuntime.isShuttingDown()) {
        return false;
    }
    await task.run();
    return true;
};
const scheduleManagedAfterPaint = (context, delayMs, run) => {
    const { state } = context;
    state.processRuntime.setManagedTimeout(() => {
        if (state.isQuitting || state.processRuntime.isShuttingDown()) {
            return;
        }
        run();
    }, delayMs);
};
const startCliUpdaters = (context) => {
    const { services } = context;
    services.claudeCliUpdater?.start();
    services.antigravityCliUpdater?.start();
};
const scheduleOrphanedHelperSweepIfPending = (context) => {
    const g = /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (globalThis));
    if (g[ORPHAN_SWEEP_DONE_SYMBOL]) {
        return;
    }
    scheduleManagedAfterPaint(context, ORPHANED_HELPERS_DELAY_MS, () => {
        if (g[ORPHAN_SWEEP_DONE_SYMBOL]) {
            return;
        }
        g[ORPHAN_SWEEP_DONE_SYMBOL] = true;
        const browserBinaryDirectories = [resolveStellaBrowserBinaryPath()]
            .filter((binaryPath) => Boolean(binaryPath))
            .map((binaryPath) => path.dirname(binaryPath));
        void sweepOrphanedHelpers({ browserBinaryDirectories }).catch((error) => {
            console.debug("[startup] Orphaned helper sweep failed:", error instanceof Error ? error.message : String(error));
        });
    });
};
const createDeferredStartupTasks = (context) => {
    const { config, state } = context;
    const isHandover = Boolean(state.handover);
    if (isHandover) {
        // During a zero-restart host+main handover, re-attach the detached host runner and resume
        // deferred CLI updaters and any pending once-per-process orphan sweep here. Cold-launch
        // tasks (including `appSourceService.start()` / launch journal reconciliation) are
        // coordinated explicitly by the Kernel swapper ONLY after both host health and UI accept.
        return [
            {
                label: "host-runner",
                run: () => {
                    getMainLogger()?.process("startup.host-runner.kickoff", {
                        elapsedMs: Math.round(process.uptime() * 1000),
                        handover: true,
                    });
                    void state.startInAppBrowserBootstrapServer?.();
                    context.services.localChatHistoryService.warmCloudConversationCache();
                    state.startHostRunner?.();
                    startCliUpdaters(context);
                    scheduleOrphanedHelperSweepIfPending(context);
                },
            },
        ];
    }
    return [
        {
            // Keep host-runner and browser bootstrap discovery un-gated by app paint so headless
            // sessions, voice tools, and browser clients never hit the 4 s synthetic paint fallback.
            label: "host-runner",
            run: () => {
                getMainLogger()?.process("startup.host-runner.kickoff", {
                    elapsedMs: Math.round(process.uptime() * 1000),
                });
                void state.startInAppBrowserBootstrapServer?.();
                context.services.localChatHistoryService.warmCloudConversationCache();
                state.startHostRunner?.();
            },
        },
        {
            // Enqueue launch journal recovery immediately after app paint before user Apply/Undo IPC.
            label: "app-source",
            afterAppPaint: true,
            run: () => {
                state.appSourceService?.start();
            },
        },
        {
            label: "companion-restore",
            afterAppPaint: true,
            run: () => {
                const stellaDataDir = state.stellaDataDirPath ?? config.stellaDataDirPath;
                if (!stellaDataDir || !getCompanionEnabled(stellaDataDir)) {
                    return;
                }
                void state.companionController
                    ?.show({ focus: false, persist: false })
                    .catch((error) => {
                    console.debug("[startup] Companion restore failed:", error instanceof Error ? error.message : String(error));
                });
            },
        },
        {
            label: "cli-updaters-schedule",
            afterAppPaint: true,
            run: () => {
                scheduleManagedAfterPaint(context, CLI_UPDATERS_START_DELAY_MS, () => {
                    startCliUpdaters(context);
                });
            },
        },
        {
            // RTKit env protection already ran synchronously at cold bootstrap; defer only the UI notice.
            label: "linux-realtime-limit-notice-schedule",
            afterAppPaint: true,
            run: () => {
                scheduleManagedAfterPaint(context, REALTIME_LIMIT_NOTICE_DELAY_MS, () => {
                    void noticeLinuxRealtimeLimitOnce({
                        showDialog: config.install !== "harness",
                        window: state.windowManager?.getFullWindow() ?? null,
                    }).catch((error) => {
                        console.debug("[startup] Real-time limit notice failed:", error instanceof Error ? error.message : String(error));
                    });
                });
            },
        },
        {
            label: "orphaned-helpers-schedule",
            afterAppPaint: true,
            run: () => {
                scheduleOrphanedHelperSweepIfPending(context);
            },
        },
        {
            // Once per install, off the startup path: the per-keystroke timing lines older
            // engines wrote to the launcher's electron.log.
            label: "launcher-log-cleanup-schedule",
            afterAppPaint: true,
            run: () => {
                scheduleManagedAfterPaint(context, LAUNCHER_LOG_CLEANUP_DELAY_MS, () => {
                    void removeEngineTimingLinesOnce().catch((error) => {
                        console.debug("[startup] Launcher log cleanup failed:", error instanceof Error ? error.message : String(error));
                    });
                });
            },
        },
    ];
};
export const startDeferredStartup = (context) => {
    const { state } = context;
    if (state.deferredStartupSequence) {
        return state.deferredStartupSequence;
    }
    state.deferredStartupSequence = (async () => {
        for (const task of createDeferredStartupTasks(context)) {
            if (task.afterAppPaint) {
                await startupAppPainted;
            }
            const completed = await runDeferredStartupTask(context, task);
            if (!completed) {
                return;
            }
        }
    })().catch((error) => {
        console.error("[startup] Deferred startup failed:", error.message);
    });
    return state.deferredStartupSequence;
};
