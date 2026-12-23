import { promises as fs } from "fs";
import { session } from "../../host/platform/index.ts";
import path from "path";
import { closeHardResetParticipants, reopenHardResetParticipants } from "./hard-reset-participants.js";
export const shutdownBootstrapRuntime = async (context, options = {}) => {
    const { lifecycle, state } = context;
    state.localChatUpdateUnsubscribe?.();
    state.localChatUpdateUnsubscribe = null;
    state.scheduleUpdateUnsubscribe?.();
    state.scheduleUpdateUnsubscribe = null;
    state.upkeepChoiceUnsubscribe?.();
    state.upkeepChoiceUnsubscribe = null;
    state.planReadingsUnsubscribe?.();
    state.planReadingsUnsubscribe = null;
    if (state.stellaHostRunner) {
        const runner = state.stellaHostRunner;
        if (lifecycle) {
            lifecycle.setRunner(null);
        }
        else {
            state.stellaHostRunner = null;
        }
        await runner.stop({ shutdownRuntime: options.stopRuntime === true });
    }
};
export const createBootstrapResetFlows = (context, options) => ({
    /** @param {{ memory?: boolean }} [what] memory: "Delete data" erases this computer's memory too; "Delete account" leaves it. */
    hardResetLocalState: async (what) => {
        const { config, services, state } = context;
        // First, while the runtime can still stop a memory merge that is writing.
        const memoryErased = what?.memory ? await services.memorySync.eraseForReset() : false;
        const hadRunner = Boolean(state.stellaHostRunner);
        services.userAskService.cancelAll();
        services.connectorCredentialService.cancelAll();
        await shutdownBootstrapRuntime(context, { stopRuntime: true });
        await services.localChatHistoryService.closeForReset();
        await closeHardResetParticipants();
        services.authService.stopAuthRefreshLoop();
        state.appReady = false;
        services.uiStateService.state.isVoiceRtcActive = false;
        services.captureService.resetForHardReset();
        state.windowManager?.restoreFullSize();
        services.securityPolicyService.clearAll();
        services.externalLinkService.clearSenderRateLimits();
        const appSession = session.fromPartition(config.sessionPartition);
        await appSession.clearStorageData().catch(() => { });
        const stellaDataDirPath = state.stellaDataDirPath ?? config.stellaDataDirPath;
        try {
            await Promise.allSettled(config.hardResetMutableHomePaths.map((relativePath) => fs.rm(path.join(stellaDataDirPath, relativePath), {
                recursive: true,
                force: true,
            })));
        }
        finally {
            await services.localChatHistoryService.reopen();
            await reopenHardResetParticipants();
        }
        if (hadRunner) {
            await options.initializeStellaHostRunner();
        }
        if (memoryErased) await services.memorySync.startOverAfterReset();
        services.uiStateService.broadcast();
        return { ok: true };
    },
});
