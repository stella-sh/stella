import { promises as fs } from "fs";
import { session } from "../../host/platform/index.ts";
import path from "path";
import { chatsWithUnsentMessages } from "@stella/contracts/unsent-messages";
import { forgetChatsOf } from "@stella/node-shared/storage/forget-chats";
import { closeHardResetParticipants, reopenHardResetParticipants } from "./hard-reset-participants.js";
import { forgetStellaDeviceIdentity } from "./host-runner.js";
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
const noteAccountChats = ({ config, state }, account) =>
    forgetChatsOf(
        state.stellaDataDirPath ?? config.stellaDataDirPath,
        account,
        account ? chatsWithUnsentMessages(state.uiStateKvStore?.snapshot() ?? {}, account) : [],
    );
export const createBootstrapResetFlows = (context, options) => ({
    /** The next start takes the account's chats away, whether or not `removeAccountChats` gets to it before. */
    noteAccountChats: (account) => noteAccountChats(context, account),
    /**
     * "Also remove your chat from this computer". The runtime takes the chats away as it starts, before it opens any.
     * `stayed` counts the chats still here by reason: "waiting" (a message only the window has), "unsure" (may be
     * another account's), "left" (couldn't be removed), "attached" (only a copy of an attachment is) or an UnsentReason (agent/src/storage/forget-chats.ts).
     * @param {string | null} account @returns {Promise<{ removed: boolean; stayed: Record<string, number> }>}
     */
    removeAccountChats: async (account) => {
        const { lifecycle, services } = context;
        // Again: a message may have failed since the sign-out noted them.
        const { noted, waiting, unsure } = await noteAccountChats(context, account);
        /** @type {Record<string, number>} */
        const stayed = { ...(waiting > 0 && { waiting }), ...(unsure > 0 && { unsure }) };
        if (noted.length === 0) return { removed: Object.keys(stayed).length === 0, stayed };
        services.userAskService.cancelAll();
        services.connectorCredentialService.cancelAll();
        await shutdownBootstrapRuntime(context, { stopRuntime: true });
        await options.initializeStellaHostRunner();
        const { left, unsent, attached } = await lifecycle.getRunner().forgottenChats();
        for (const id of noted) {
            const reason = left.includes(id) ? "left" : unsent[id];
            if (reason) stayed[reason] = (stayed[reason] ?? 0) + 1;
        }
        // Written here before the sign-in and copied to one of those chats, but not all of it.
        const copies = Object.values(unsent).filter((reason) => reason === "copy").length;
        if (copies > 0) stayed.copy = copies;
        // The chat went, but this computer may have the only full copy of something attached in it.
        const withAttached = Object.keys(attached).length;
        if (withAttached > 0) stayed.attached = withAttached;
        return { removed: Object.keys(stayed).length === 0, stayed };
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
            await forgetStellaDeviceIdentity(context, stellaDataDirPath);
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
