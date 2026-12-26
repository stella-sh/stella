import { AGENT_STREAM_EVENT_TYPES, isTaskLifecycleEventType, isTaskLifecycleTerminalType, } from "@stella/contracts/agent-runtime";
import { RemoteRuntimeHost } from "@stella/runtime/host/remote";
import { createRuntimeUnavailableError } from "@stella/contracts/protocol/rpc-peer";
import { readConfiguredBackendUrl } from "@stella/contracts/stella-api";
import { tokenSubject } from "./services/engine-account-access.js";

/** Longer isn't waited for the runtime of the account before: a sign-in goes on whatever it does. */
const LEAVE_DRIVE_MS = 2_000;
const isRunTerminalEvent = (type) => type === AGENT_STREAM_EVENT_TYPES.RUN_FINISHED;
export class RuntimeHostAdapter {
    host;
    lastHealth = null;
    lastRuntimeHealth = null;
    connected = false;
    started = false;
    lastConfigureError = null;
    lastAvailabilitySnapshot = null;
    pendingConfig = { cloudSyncEnabled: true };
    queuedConfigPatch = {};
    configFlushQueued = false;
    /** Whose sign-in the runtime got. */
    account = null;
    leaving = false;
    availabilityListeners = new Set();
    constructor(options) {
        this.onAuthTokenChanged = options.onAuthTokenChanged;
        this.onAccountLeft = options.onAccountLeft;
        this.accountNote = options.accountNote;
        this.localChatServers = options.localChatServers;
        this.host = new RemoteRuntimeHost(options);
        this.host.on("runtime-connected", () => {
            this.connected = true;
            if (this.lastHealth && !this.lastHealth.ready) {
                this.lastHealth = { ready: false };
            }
            this.emitAvailabilityChange();
            if (this.started && Object.keys(this.pendingConfig).length > 0) {
                void this.host.configure(this.pendingConfig).catch(() => { });
            }
        });
        this.host.on("runtime-disconnected", ({ reason }) => {
            this.connected = false;
            this.lastRuntimeHealth = null;
            this.lastHealth = { ready: false, reason };
            this.emitAvailabilityChange();
        });
        this.host.on("runtime-ready", (snapshot) => {
            this.lastRuntimeHealth = snapshot;
            this.emitAvailabilityChange();
        });
    }
    emitAvailabilityChange() {
        const snapshot = this.getAvailabilitySnapshot();
        if (this.lastAvailabilitySnapshot &&
            this.lastAvailabilitySnapshot.connected === snapshot.connected &&
            this.lastAvailabilitySnapshot.ready === snapshot.ready &&
            this.lastAvailabilitySnapshot.reason === snapshot.reason) {
            return;
        }
        this.lastAvailabilitySnapshot = snapshot;
        for (const listener of this.availabilityListeners) {
            listener(snapshot);
        }
    }
    waitForAvailability(predicate, timeoutMs, fallbackMessage) {
        const initial = this.getAvailabilitySnapshot();
        if (predicate(initial)) {
            return Promise.resolve();
        }
        return new Promise(/** @param {(value?: void) => void} resolve */ (resolve, reject) => {
            const timer = setTimeout(() => {
                unsubscribe();
                reject(createRuntimeUnavailableError(this.getAvailabilitySnapshot().reason ?? fallbackMessage));
            }, timeoutMs);
            const unsubscribe = this.onAvailabilityChange((snapshot) => {
                if (!predicate(snapshot)) {
                    return;
                }
                clearTimeout(timer);
                unsubscribe();
                resolve();
            });
        });
    }
    getAvailabilitySnapshot() {
        const ready = Boolean(this.connected && this.lastRuntimeHealth?.ready);
        const reason = this.lastRuntimeHealth && !this.lastRuntimeHealth.ready
            ? "Stella runtime host is not ready."
            : (this.lastHealth?.reason ??
                (!this.connected
                    ? "Stella runtime client is not connected."
                    : undefined));
        return {
            connected: this.connected,
            ready,
            ...(reason ? { reason } : {}),
            ...(this.lastRuntimeHealth?.pendingWorkerRestart
                ? { pendingRuntimeRestart: true }
                : {}),
        };
    }
    onAvailabilityChange(listener) {
        this.availabilityListeners.add(listener);
        return () => {
            this.availabilityListeners.delete(listener);
        };
    }
    /**
     * Whose sign-in it is, null for nobody, undefined while that isn't known. Without a token it is what the app noted at
     * the sign-in: without a connection, or once the server ended the session, it is still that account's until it is
     * signed out.
     */
    accountHere() {
        const signedIn = tokenSubject(this.pendingConfig.authToken ?? null);
        if (signedIn) return signedIn;
        const note = this.accountNote?.();
        if (note) return note.signedOut ? null : note.userId;
        return this.pendingConfig.hasConnectedAccount === false ? null : undefined;
    }
    /** The account the runtime works for is signed out, or another one is signed in. */
    accountLeft() {
        const next = this.accountHere();
        const left = this.account !== null && next !== undefined && next !== this.account;
        if (!left && next) {
            this.account = next;
        }
        return left;
    }
    async start() {
        this.accountLeft();
        this.pendingConfig.account = this.accountHere();
        await this.host.start();
        this.started = true;
        if (Object.keys(this.pendingConfig).length > 0) {
            try {
                await this.host.configure(this.pendingConfig);
                this.lastConfigureError = null;
            }
            catch (error) {
                this.lastConfigureError =
                    error instanceof Error
                        ? error.message
                        : String(error ?? "Runtime configure failed.");
                throw error;
            }
        }
        this.lastRuntimeHealth = await this.host.health();
        this.lastHealth = await this.host.healthCheck();
        this.emitAvailabilityChange();
    }
    async stop(options = {}) {
        this.started = false;
        await this.host.stop({
            shutdownRuntime: options.shutdownRuntime === true,
            quit: options.quit === true,
            relaunching: options.relaunching === true,
            ...(options.comingBack === true ? { comingBack: true } : {}),
            ...(options.exitTimeoutMs !== undefined ? { exitTimeoutMs: options.exitTimeoutMs } : {}),
        });
    }
    async ensureWorkerStarted() {
        if (!this.started) {
            return;
        }
        await this.host.ensureWorkerStarted();
        this.lastRuntimeHealth = await this.host.health();
        this.lastHealth = await this.host.healthCheck();
        this.emitAvailabilityChange();
    }
    requestRuntimeRestart(options) {
        return options ? this.host.requestRuntimeRestart(options) : this.host.requestRuntimeRestart();
    }
    applyRuntimeChanges(paths, options) {
        return options ? this.host.applyRuntimeChanges(paths, options) : this.host.applyRuntimeChanges(paths);
    }
    activeRuntimeDir() {
        return this.host.activeRuntimeDir();
    }
    canActivateRuntime() {
        return this.host.canActivateRuntime();
    }
    activateRuntime(targetDir, rollback, commit, sourceDir) {
        return this.host.activateRuntime(targetDir, rollback, commit, sourceDir);
    }
    restartRuntimeWorker() {
        return this.host.restartRuntimeWorker();
    }
    runtimeRestarted(timeoutMs) {
        return new Promise((resolve) => {
            let dropped = false;
            const offs = [];
            const done = (value) => {
                clearTimeout(timer);
                for (const off of offs) off();
                resolve(value);
            };
            const timer = setTimeout(() => done(false), timeoutMs);
            timer.unref?.();
            offs.push(this.host.on("runtime-disconnected", () => {
                dropped = true;
            }));
            offs.push(this.onAvailabilityChange((snapshot) => {
                if (dropped && snapshot.connected && snapshot.ready) done(true);
            }));
        });
    }
    async replying() {
        if (!this.started) {
            return false;
        }
        const health = await this.host.health().catch(() => null);
        return health?.replying === true;
    }
    /** An answer, a task or a helper is under way in a chat of the account. */
    async accountBusy() {
        if (!this.started) {
            return false;
        }
        const health = await this.host.health().catch(() => null);
        return health?.accountBusy === true;
    }
    async answering() {
        if (!this.started) {
            return false;
        }
        const health = await this.host.health().catch(() => null);
        return health?.answering === true;
    }
    queueRuntimeConfigPatch(patch) {
        this.pendingConfig = {
            ...this.pendingConfig,
            ...patch,
        };
        this.queuedConfigPatch = {
            ...this.queuedConfigPatch,
            ...patch,
        };
        if (!this.started) {
            return;
        }
        if (this.configFlushQueued) {
            return;
        }
        this.configFlushQueued = true;
        queueMicrotask(() => {
            this.configFlushQueued = false;
            if (!this.started) {
                return;
            }
            const nextPatch = this.queuedConfigPatch;
            this.queuedConfigPatch = {};
            // What runs there is that account's, so this runtime never gets another sign-in: a new one starts with it.
            if (this.accountLeft()) {
                if (!this.leaving) this.onAccountLeft?.();
                this.leaving = true;
                return;
            }
            const account = this.accountHere();
            if (account !== this.pendingConfig.account) {
                this.pendingConfig.account = account;
                nextPatch.account = account;
            }
            if (Object.keys(nextPatch).length === 0) {
                return;
            }
            void this.host.configure(nextPatch).then(() => {
                this.lastConfigureError = null;
            }, (error) => {
                this.lastConfigureError =
                    error instanceof Error
                        ? error.message
                        : String(error ?? "Runtime configure failed.");
                console.warn("[stella-runtime-adapter] Failed to apply runtime config patch:", {
                    patch: nextPatch,
                    error: this.lastConfigureError,
                });
            });
        });
    }
    async waitUntilConnected(timeoutMs = 10_000) {
        if (this.getAvailabilitySnapshot().connected) {
            return;
        }
        await this.waitForAvailability((snapshot) => snapshot.connected, timeoutMs, "Stella runtime client is not connected.");
    }
    setBackendUrl(value) {
        this.queueRuntimeConfigPatch({ backendUrl: value ?? null });
    }
    setAuthToken(value) {
        this.queueRuntimeConfigPatch({ authToken: value });
        this.onAuthTokenChanged?.(value ?? null);
    }
    setHasConnectedAccount(value) {
        this.queueRuntimeConfigPatch({ hasConnectedAccount: value });
    }
    forgetEnteredValues() {
        this.queueRuntimeConfigPatch({ enteredValuesForgottenAt: Date.now() });
    }
    setCloudSyncEnabled(enabled) {
        this.queueRuntimeConfigPatch({ cloudSyncEnabled: Boolean(enabled) });
    }
    refreshLocalLlmCredentials() {
        this.queueRuntimeConfigPatch({
            localLlmCredentialsUpdatedAt: Date.now(),
        });
    }
    getStellaSiteAuth() {
        const baseUrl = readConfiguredBackendUrl(this.pendingConfig.backendUrl ?? null);
        const authToken = this.pendingConfig.authToken?.trim() || null;
        if (!baseUrl || !authToken) {
            return null;
        }
        return { baseUrl, authToken };
    }
    async agentHealthCheck() {
        try {
            const value = await this.host.healthCheck();
            this.lastHealth = value ?? { ready: false };
        }
        catch (error) {
            this.lastHealth = {
                ready: false,
                reason: error instanceof Error
                    ? error.message
                    : String(error ?? "Stella runtime client is not connected."),
            };
        }
        this.emitAvailabilityChange();
        return this.lastHealth;
    }
    async callRuntime(method, ...args) {
        const call = this.host[method];
        if (typeof call !== "function") {
            throw new Error(`Unknown runtime call: ${method}`);
        }
        return await call.apply(this.host, args);
    }
    async listModels(request = {}) {
        return await this.host.listModels(request);
    }
    async sendAgentInput(payload) {
        return await this.host.sendAgentInput(payload);
    }
    runAutomationTurn(payload) {
        return this.host.runAutomationTurn(payload);
    }
    createBackgroundAgent(payload) {
        return this.host.createBackgroundAgent(payload);
    }
    messageAgent(payload) {
        return this.host.messageAgent(payload);
    }
    stopAgent(threadId) {
        return this.host.stopAgent(threadId);
    }
    eraseAgentThreads(threadPrefix) {
        return this.host.eraseAgentThreads(threadPrefix);
    }
    takeOverClaudeSessions(login) {
        return this.host.takeOverClaudeSessions(login);
    }
    /** What the account before has in the Drive's place goes away first. The next runtime does it if there is no answer. */
    async leaveDrive() {
        if (!this.started) return false;
        return await Promise.race([
            this.host.leaveDrive().catch(() => false),
            new Promise((resolve) => setTimeout(() => resolve(false), LEAVE_DRIVE_MS).unref?.()),
        ]);
    }
    forgottenChats() {
        return this.host.forgottenChats();
    }
    persistVoiceTranscript(args) {
        return this.host.persistVoiceTranscript(args);
    }
    async handleVoiceChat(payload, callbacks) {
        const requestId = (typeof payload?.requestId === "string" && payload.requestId.trim()) ||
            globalThis.crypto?.randomUUID?.() ||
            `voice-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        let lastRunEventSeq = 0;
        let lastTaskEventSeq = 0;
        const activeTaskIds = new Set();
        const knownRunIds = new Set();
        let runTerminated = false;
        let unsubscribe = () => { };
        const maybeUnsubscribe = () => {
            if (!runTerminated || activeTaskIds.size > 0) {
                return;
            }
            unsubscribe();
        };
        const dispatch = (event) => {
            if (event.runId) {
                knownRunIds.add(event.runId);
            }
            const taskLifecycleEvent = isTaskLifecycleEventType(event.type);
            if (taskLifecycleEvent) {
                if (event.seq <= lastTaskEventSeq) {
                    return;
                }
                lastTaskEventSeq = event.seq;
            }
            else {
                if (event.seq <= lastRunEventSeq) {
                    return;
                }
                lastRunEventSeq = event.seq;
            }
            if (event.type === AGENT_STREAM_EVENT_TYPES.AGENT_STARTED &&
                event.agentId) {
                activeTaskIds.add(event.agentId);
            }
            else if (isTaskLifecycleTerminalType(event.type) && event.agentId) {
                activeTaskIds.delete(event.agentId);
            }
            switch (event.type) {
                case AGENT_STREAM_EVENT_TYPES.STATUS:
                    callbacks.onStatus?.(event);
                    break;
                case AGENT_STREAM_EVENT_TYPES.TOOL_START:
                    callbacks.onToolStart(event);
                    break;
                case AGENT_STREAM_EVENT_TYPES.TOOL_END:
                    callbacks.onToolEnd(event);
                    break;
                case AGENT_STREAM_EVENT_TYPES.RUN_FINISHED:
                    callbacks.onRunFinished(event);
                    break;
                default:
                    if (taskLifecycleEvent) {
                        callbacks.onAgentEvent?.({
                            type: event.type,
                            conversationId: payload.conversationId,
                            rootRunId: event.runId,
                            agentId: event.agentId ?? "",
                            agentType: event.agentType ?? "",
                            ...(event.description ? { description: event.description } : {}),
                            ...(event.parentAgentId
                                ? { parentAgentId: event.parentAgentId }
                                : {}),
                            ...(event.result ? { result: event.result } : {}),
                            ...(event.error ? { error: event.error } : {}),
                            ...(event.statusText ? { statusText: event.statusText } : {}),
                            ...(event.groupKey ? { groupKey: event.groupKey } : {}),
                            ...(event.groupLabel ? { groupLabel: event.groupLabel } : {}),
                        });
                    }
                    break;
            }
            if (isRunTerminalEvent(event.type)) {
                runTerminated = true;
            }
            maybeUnsubscribe();
        };
        const offEvent = this.host.on("voice-agent-event", (eventPayload) => {
            if (eventPayload.requestId !== requestId) {
                return;
            }
            dispatch(eventPayload.event);
        });
        unsubscribe = () => {
            offEvent();
        };
        try {
            return await this.host.voiceOrchestratorChat({
                ...payload,
                requestId,
            });
        }
        catch (error) {
            unsubscribe();
            throw error;
        }
    }
    getVoiceOrchestratorConfig(payload) {
        return this.host.voiceOrchestratorConfig(payload);
    }
    executeVoiceTool(payload) {
        return this.host.voiceExecuteTool(payload);
    }
    webSearch(query, options) {
        return this.host.webSearch(query, options);
    }
    runOneShotCompletion(payload) {
        return this.host.runOneShotCompletion(payload);
    }
    cancelOneShotCompletion(payload) {
        return this.host.cancelOneShotCompletion(payload);
    }
    onOneShotDelta(listener) {
        return this.host.on("one-shot-delta", listener);
    }
    listCronJobs() {
        return this.host.listCronJobs();
    }
    listHeartbeats() {
        return this.host.listHeartbeats();
    }
    runCronJob(jobId) {
        return this.host.runCronJob(jobId);
    }
    removeCronJob(jobId) {
        return this.host.removeCronJob(jobId);
    }
    updateCronJob(jobId, patch) {
        return this.host.updateCronJob(jobId, patch);
    }
    upsertHeartbeat(input) {
        return this.host.upsertHeartbeat(input);
    }
    runHeartbeat(conversationId) {
        return this.host.runHeartbeat(conversationId);
    }
    listConversationEvents(args) {
        return this.host.listConversationEvents(args);
    }
    onScheduleUpdated(listener) {
        return this.host.on("schedule-updated", listener);
    }
    onModelCatalogUpdated(listener) {
        return this.host.on("model-catalog-updated", listener);
    }
    onLocalChatUpdated(listener) {
        return this.host.on("local-chat-updated", listener);
    }
    async piChat(request) {
        if (this.localChatServers?.keepsHere(request)) return { imported: 0, answering: false, kept: true };
        return await this.host.piChat(request);
    }
    prewarmRuntime() {
        this.host.prewarm();
    }
    onPiChatEvents(listener) {
        return this.host.on("pi-chat-events", listener);
    }
    async killAllShells() {
        await this.host.killAllShells();
    }
    async resumeUpkeep() {
        await this.host.resumeUpkeep();
    }
    onPlanReadingsChanged(listener) {
        return this.host.on("plan-readings-changed", listener);
    }
    onUpkeepChoiceChanged(listener) {
        return this.host.on("upkeep-choice-changed", listener);
    }
    googleWorkspaceGetAuthStatus() {
        return this.host.googleWorkspaceGetAuthStatus();
    }
    driveKeepState(paths) {
        return this.host.driveKeepState(paths);
    }
    driveEnsureLocal(paths) {
        return this.host.driveEnsureLocal(paths);
    }
    driveNotices(close) {
        return this.host.driveNotices(close);
    }
    driveSetKept(paths, kept) {
        return this.host.driveSetKept(paths, kept);
    }
    googleWorkspaceConnect() {
        return this.host.googleWorkspaceConnect();
    }
    googleWorkspaceDisconnect() {
        return this.host.googleWorkspaceDisconnect();
    }
    answerRemoteExecutionRequest(params) {
        return this.host.answerRemoteExecutionRequest(params);
    }
}
