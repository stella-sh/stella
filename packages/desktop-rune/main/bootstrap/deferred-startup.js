import path from "node:path";
import { getMainLogger } from "../observability/main-logger.js";
import { whenHostActive } from "../launcher-client.js";
import { startupAppPainted } from "../observability/app-paint.js";
import { sweepOrphanedHelpers } from "../services/orphaned-helpers.js";
import { resolveStellaBrowserBinaryPath } from "../utils/stella-browser-paths.js";
import { getCompanionEnabled } from "@stella/node-shared/preferences/local-preferences";
import { noticeLinuxRealtimeLimitOnce } from "../linux-realtime-limit.js";
import { removeEngineTimingLinesOnce } from "../observability/launcher-log-cleanup.js";
import { engineHasWakeWord } from "../services/engine-wake-word.js";
import { isMeteredConnection } from "../services/model-download.js";
import { prefetchWakeModels } from "../services/wake-word-model.js";
const CLI_UPDATERS_START_DELAY_MS = 1_500;
const REALTIME_LIMIT_NOTICE_DELAY_MS = 2_000;
const ORPHANED_HELPERS_DELAY_MS = 3_000;
const VOICE_MODELS_PREFETCH_DELAY_MS = 4_000;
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
const scheduleVoiceModelsPrefetch = (context) => {
    if (process.env.STELLA_DISABLE_MODEL_PREFETCH === "1") {
        return;
    }
    scheduleManagedAfterPaint(context, VOICE_MODELS_PREFETCH_DELAY_MS, () => {
        void (async () => {
            if (await isMeteredConnection()) {
                getMainLogger()?.process("voice-models.prefetch-deferred-metered");
                return;
            }
            if (context.state.isQuitting || context.state.processRuntime.isShuttingDown()) {
                return;
            }
            if (engineHasWakeWord()) {
                await prefetchWakeModels();
            }
            if (context.state.isQuitting || context.state.processRuntime.isShuttingDown()) {
                return;
            }
            if (await isMeteredConnection()) {
                getMainLogger()?.process("voice-models.prefetch-deferred-metered");
                return;
            }
            if (context.state.isQuitting || context.state.processRuntime.isShuttingDown()) {
                return;
            }
            context.state.prefetchLocalDictationModel?.();
        })().catch((error) => {
            console.debug("[startup] Voice model prefetch failed:", error instanceof Error ? error.message : String(error));
        });
    });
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
                    scheduleVoiceModelsPrefetch(context);
                },
            },
        ];
    }
    return [
        {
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
            label: "app-source",
            afterAppPaint: true,
            run: async () => {
                // Source sync and draft checks must see the selection that actually painted.
                await whenHostActive();
                if (!state.isQuitting && !state.processRuntime.isShuttingDown()) state.appSourceService?.start();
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
            label: "voice-models-prefetch-schedule",
            afterAppPaint: true,
            run: () => {
                scheduleVoiceModelsPrefetch(context);
            },
        },
        {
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
