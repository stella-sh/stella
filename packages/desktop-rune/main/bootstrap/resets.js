import { promises as fs } from "fs";
import { session } from "../../host/platform/index.ts";
import path from "path";
import { forgetChatsOf } from "@stella/node-shared/storage/forget-chats";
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
    /**
     * "Also remove your chat from this computer". The runtime takes the chats away as it starts, before it opens any.
     * @param {string | null} account @returns {Promise<{ removed: boolean }>}
     */
    removeAccountChats: async (account) => {
        const { config, lifecycle, services, state } = context;
        const { noted, unsure } = await forgetChatsOf(state.stellaDataDirPath ?? config.stellaDataDirPath, account);
        if (noted === 0) return { removed: !unsure };
        services.userAskService.cancelAll();
        services.connectorCredentialService.cancelAll();
        await shutdownBootstrapRuntime(context, { stopRuntime: true });
        await options.initializeStellaHostRunner();
        const { left, unsent } = await lifecycle.getRunner().forgottenChats();
        return { removed: !unsure && left + unsent === 0 };
    },
    hardResetLocalState: async () => {
        const { config, services, state } = context;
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
        services.uiStateService.broadcast();
        return { ok: true };
    },
});
