import { linuxStorageUnavailable } from "@stella/node-shared/shared/protected-storage";
import { registerBootstrapIpcHandlers } from "./ipc.js";
import { createBootstrapResetFlows } from "./resets.js";
import { initializeStellaHostRunner } from "./host-runner.js";
import {} from "./context.js";
import { createBootstrapInitialWindows, launchBootstrapAppShell, prepareBootstrapAppShell, } from "./app-shell.js";
import { createManagedResource } from "../managed-resource.js";
import { getMainLogger } from "../observability/main-logger.js";
import { reportLauncherStartupFailed, reportRuntimeStarted } from "../launcher-client.js";
const BACKGROUND_RUNTIME_RETRY_DELAY_MS = 2_000;
/** Host runner starts that fail in a row before the launcher is told startup failed for good (about 6 s of retries). */
const RUNTIME_FAILURES_BEFORE_REPORT = 3;
export const initializeBootstrapApplication = async (context) => {
    const { services } = context;
    services.localChatHistoryService.warmCloudConversationCache();
    if (!context.state.handover) {
        services.authService.captureInitialAuthUrl(process.argv);
    }
    await prepareBootstrapAppShell(context);
    createBootstrapInitialWindows(context);
    const ipcStartedAt = performance.now();
    registerBootstrapIpcHandlers(context, createBootstrapResetFlows(context, {
        initializeStellaHostRunner: () => initializeStellaHostRunner(context),
    }));
    getMainLogger()?.process("startup.ipc-registered", {
        elapsedMs: Math.round(process.uptime() * 1000),
        durationMs: Math.round(performance.now() - ipcStartedAt),
    });
    let runtimeFailures = 0;
    const hostRunnerResource = createManagedResource({
        processRuntime: context.state.processRuntime,
        canStart: () => !context.state.isQuitting,
        create: () => null,
        start: async () => {
            await initializeStellaHostRunner(context);
            runtimeFailures = 0;
            reportRuntimeStarted();
        },
        stop: async () => { },
        oneShot: true,
        retry: { fixedDelayMs: BACKGROUND_RUNTIME_RETRY_DELAY_MS },
        onError: (error) => {
            console.error("[startup] Failed to initialize Stella host runner:", error);
            // A painted window whose runtime never comes up is not a working Stella: after a few tries the supervisor is
            // told (status file phase "failed"), so it recovers this start instead of keeping the window for silence.
            // Retrying a temporarily inaccessible Linux identity can recover when the keyring
            // unlocks. Reinstalling the app cannot unlock it, and must not discard the user's edits.
            if (linuxStorageUnavailable(error)) {
                runtimeFailures = 0;
                return;
            }
            runtimeFailures += 1;
            if (runtimeFailures === RUNTIME_FAILURES_BEFORE_REPORT && !context.state.isQuitting) {
                reportLauncherStartupFailed(`The Stella runtime didn't start: ${String(error)}`);
            }
        },
    });
    context.state.startHostRunner = () => hostRunnerResource.start();
    launchBootstrapAppShell(context);
    services.authService.prefetchAuthToken();
};
