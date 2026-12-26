import { promises as fs } from "fs";
import { session } from "../../host/platform/index.ts";
import path from "path";
import { chatsWithUnsentMessages } from "@stella/contracts/unsent-messages";
import { forgetChatsOf } from "@stella/node-shared/storage/forget-chats";
import { forgetOwnerGeneration } from "@stella/node-shared/storage/owner-generations";
import { noteAccountChange, openSignedOutPeriod } from "@stella/node-shared/storage/account-change";
import { closeHardResetParticipants, reopenHardResetParticipants } from "./hard-reset-participants.js";
import { SIGNED_OUT_NOTE } from "../services/user-ask-service.js";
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
/** After a sign-out that also removes the chats, the window asks for that. Without it the runtime starts again anyway. */
const REMOVAL_WAIT_MS = 30_000;
export const createBootstrapResetFlows = (context, options) => {
    let turn = Promise.resolve();
    /** @template T @param {() => Promise<T>} work @returns {Promise<T>} */
    const inTurn = (work) => {
        const done = turn.then(work);
        turn = done.then(() => { }, () => { });
        return done;
    };
    const stop = async () => {
        context.services.userAskService.cancelAll(SIGNED_OUT_NOTE);
        context.services.connectorCredentialService.cancelAll();
        await shutdownBootstrapRuntime(context, { stopRuntime: true });
    };
    const start = async () => {
        if (context.lifecycle.getRunner()) return;
        for (let tries = 1; !context.state.isQuitting; tries += 1) {
            try {
                return await options.initializeStellaHostRunner();
            } catch (error) {
                if (tries === 3) throw error;
                await new Promise((resolve) => setTimeout(resolve, 2_000));
            }
        }
    };
    context.state.restartRuntimeForAccount = () =>
        void inTurn(async () => {
            const runner = context.lifecycle.getRunner();
            const account = runner?.accountHere();
            const dataDir = context.state.stellaDataDirPath ?? context.config.stellaDataDirPath;
            if (account === null && runner?.account) openSignedOutPeriod(dataDir, runner.account);
            if (account) {
                noteAccountChange(dataDir, account);
                if (!(await runner.leaveDrive().catch(() => false))) console.warn("[auth] The Drive folder of the account before is put away by the next runtime.");
            }
            await stop();
            await start();
        }).catch((error) => console.error("[auth] Couldn't restart Stella's runtime for the account now signed in.", error));
    return {
    /**
     * Before the account is signed out: what runs for it pauses, with its own sign-in still there for what is finished.
     * It goes on once the account is back (desktop-chats.ts), and the runtime that starts next works for nobody else.
     */
    pauseAccountWork: (leaving) => inTurn(async () => {
        // The runtime knows the account even if its cached sign-in hint was lost. Protect
        // files written by its commands from the moment the handoff begins.
        const runner = context.lifecycle.getRunner();
        const account = runner?.account ?? leaving;
        if (account) openSignedOutPeriod(context.state.stellaDataDirPath ?? context.config.stellaDataDirPath, account);
        await stop();
    }),
    isWorking: async () => (await context.lifecycle.getRunner()?.accountBusy()) === true,
    startRuntime: (options = {}) => {
        if (options.afterRemoval) setTimeout(() => void inTurn(start).catch(() => { }), REMOVAL_WAIT_MS).unref?.();
        else return inTurn(start);
    },
    /** The next start takes the account's chats away, whether or not `removeAccountChats` gets to it before. */
    noteAccountChats: (account) => noteAccountChats(context, account),
    /**
     * "Also remove your chat from this computer". The runtime takes the chats away as it starts, before it opens any.
     * `stayed` counts the chats still here by reason: "waiting" (a message only the window has), "unsure" (may be
     * another account's), "left" (couldn't be removed), "attached" (only a copy of an attachment is) or an UnsentReason (agent/src/storage/forget-chats.ts).
     * @param {string | null} account @returns {Promise<{ removed: boolean; stayed: Record<string, number> }>}
     */
    removeAccountChats: (account) => inTurn(async () => {
        const { lifecycle } = context;
        // Again: a message may have failed since the sign-out noted them.
        const { noted, waiting, unsure } = await noteAccountChats(context, account);
        /** @type {Record<string, number>} */
        const stayed = { ...(waiting > 0 && { waiting }), ...(unsure > 0 && { unsure }) };
        if (noted.length === 0) {
            await start();
            return { removed: Object.keys(stayed).length === 0, stayed };
        }
        await stop();
        if (account) {
            try {
                forgetOwnerGeneration(context.state.stellaDataDirPath ?? context.config.stellaDataDirPath, account);
            } catch (error) {
                console.warn("[auth] Couldn't forget the account's generation.", error);
            }
        }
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
    }),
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
    };
};
