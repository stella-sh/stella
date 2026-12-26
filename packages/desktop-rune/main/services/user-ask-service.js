import { actionCardResultOf, isActionCardRecord, normalizeActionCard } from "@stella/contracts/action-cards";
const CARD_RECORDS_FILE = "user-ask-card-records.json";
const CARD_RECORDS_LIMIT = 500;
const CARD_RESULTS_FILE = "user-ask-card-results.json";
const CARD_RESULTS_LIMIT = 200;
import { savedAgeMs, serverNow } from "@stella/contracts/server-clock";
import { randomInt, randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { spawn } from "node:child_process";
import { BackendClient } from "@stella/contracts/backend/client";
import { leaseBackendClient } from "@stella/contracts/backend/shared-client";
import { redactSensitiveText } from "@stella/contracts/sensitive-data";
import {
  EMPTY_SECRET_FINGERPRINTS,
  SECRET_REDACTION_MARK,
  createSecretFingerprintParams,
  fingerprintSecrets,
  mergeSecretFingerprints,
  redactSecretFingerprints,
} from "@stella/contracts/secret-redaction";
import { PI_LATE_ANSWER_PREFIX } from "@stella/contracts/pi-chat";
import { getUserAskNotifications, setUserAskNotifications } from "@stella/node-shared/preferences/local-preferences";
import { secureFieldScript, secureFillHash, secureFillReceipt } from "@stella/contracts/secure-fill";
import {
  USER_ASK_EXPIRED_NOTE,
  USER_ASK_KINDS,
  USER_ASK_LEGACY_LEVEL,
  USER_ASK_SCHEMA_VERSION,
  clampUserAskTimeoutMs,
  isUserAskSecretHandle,
  normalizeUserAskDeclineReason,
  normalizeUserAskNote,
  normalizeUserAskQuestions,
  normalizeSavedValuePart,
  savedServiceMatch,
  savedValueLabel,
  userAskFieldIsRememberable,
  USER_ASK_CLOUD_ORIGIN_DEVICE_ID,
  userAskAcceptsAnswer,
  userAskAwaitsAnswer,
  userAskDeclinedNote,
  userAskDefaultedResolution,
  userAskIsOpen,
  userAskQuestionsOf,
  userAskReadableAnswers,
  userAskTierFor,
  userAskTierOf,
  userAskTitleOf,
  userAskTtlMs,
  validateUserAskResponses,
  userAskComputerBound,
  userAskDetailForOlderBackend,
  userAskCardOf,
  userAskShowsOn,
} from "@stella/contracts/user-ask";
import { protectValue } from "@stella/node-shared/shared/protected-storage";
import { accountOf, OTHER_ACCOUNT_MESSAGE } from "./work-account.js";
import { readPrivateJsonValueSync, writePrivateFileSync } from "@stella/node-shared/shared/private-fs";
import { showStellaNotification } from "./notification-service.js";
import { PendingRequestStore } from "./pending-request-store.js";
import { SavedSecureValues, matchSavedFields } from "./saved-secure-values.js";
import { SavedValuesSync } from "./saved-values-sync.js";
import { t } from "./i18n-service.js";
import {
  canSealUserAskValue,
  createUserAskRecipientKey,
  hybridPinKey,
  hybridPinServer,
  openUserAskSealedValue,
  sealUserAskValue,
} from "@stella/contracts/user-ask-seal";
import { userAskCardRecord, userAskCardResult, userAskClosed, userAskOpened, userAskSecureValuesSyncChanged, userAskUpdated } from "../api/events.js";
const KEYCHAIN_FALLBACK_FILE = "user-ask-keychain.json";
const SAVED_SUMMARY_LIMIT = 60;
const RELEASES_PER_HOUR = 20;
const RELEASE_LOG_FILE = "saved-value-releases.json";
const HYBRID_PEERS_FILE = "user-ask-hybrid-peers.json";
const RELEASE_LOG_LIMIT = 50;
const KEYCHAIN_SCOPE_PREFIX = "user-ask-keychain";
const COMMAND_PLACEHOLDER = "{{secret}}";
const sharedHandles = (handles) => {
    const seen = new Set();
    const shared = new Set();
    for (const handle of Object.values(handles)) {
        if (seen.has(handle)) {
            shared.add(handle);
        }
        seen.add(handle);
    }
    return shared;
};
const handlesAreDistinct = (handles) => sharedHandles(handles).size === 0;
const COMMAND_SECRET_ENV_VAR = "STELLA_SECRET";
const COMMAND_TIMEOUT_MS = 2 * 60_000;
const COMMAND_OUTPUT_LIMIT = 4000;
const RECEIPT_DETAIL_LIMIT = 2000;
const CLOUD_ASKS_PATH = "/api/user-asks";
const CLOUD_NOTIFICATIONS_PATH = "/api/user-asks/notifications";
const CLOUD_OPEN_ASKS_VIEW = "userAsks.open";
const CLOUD_REQUEST_TIMEOUT_MS = 10_000;
const REMOTE_ANSWER_POLL_MS = 15_000;
const OTHER_COMPUTER_BANNER_DELAY_MS = 2 * 60_000;
const AWAY_EVENTS = ["blur", "hide", "minimize", "closed"];
const ACCOUNT_FIELD_PATTERN = /^(user(name)?|e-?mail|login|account|handle|user ?id)$/i;
const mergeFingerprints = mergeSecretFingerprints;
const normalizeSaveRequest = (input) => {
    if (!input || typeof input !== "object") {
        return null;
    }
    const service = normalizeSavedValuePart(input.service);
    return {
        service,
        account: usableAccount(service, input.account),
        replace: input.replace === true,
    };
};
const accountFromAnswer = (fields, values) => {
    for (const field of fields) {
        if (field.sensitive) {
            continue;
        }
        const value = values[field.id];
        if (typeof value === "string" &&
            value.trim() &&
            (ACCOUNT_FIELD_PATTERN.test(field.id.replace(/_/g, " ")) ||
                ACCOUNT_FIELD_PATTERN.test(field.label.trim()))) {
            return normalizeSavedValuePart(value);
        }
    }
    return "";
};
const sameAccount = (left, right) => left.trim().toLowerCase() === right.trim().toLowerCase();
const usableAccount = (service, account) => {
    const value = normalizeSavedValuePart(account);
    if (!value ||
        value.includes(SECRET_REDACTION_MARK) ||
        /\[redacted[^\]]*\]/i.test(value) ||
        (service && sameAccount(value, service))) {
        return "";
    }
    return value;
};
const ownerOfRequest = (request) => ({
    ...(typeof request?.agentId === "string" && request.agentId ? { threadId: request.agentId } : {}),
    ...(typeof request?.conversationId === "string" && request.conversationId
        ? { conversationId: request.conversationId }
        : {}),
});
const mirroredAskOf = (row) => {
    if (!row || typeof row !== "object") {
        return null;
    }
    const { title: _title, urgency, escalationLevel: _level, nextEscalationAt: _next, ...ask } = row;
    if (typeof ask.askId !== "string" ||
        !ask.askId ||
        !USER_ASK_KINDS.includes(ask.kind) ||
        typeof ask.conversationId !== "string" ||
        typeof ask.revision !== "number" ||
        typeof ask.state !== "string" ||
        !userAskAwaitsAnswer(ask.state) ||
        !ask.detail ||
        typeof ask.detail !== "object" ||
        ask.detail.kind !== ask.kind) {
        return null;
    }
    return { ...ask, tier: userAskTierOf(ask.tier ?? urgency), relayed: true };
};
const storeKeychainFallback = (stellaAppDir, target, value) => {
    const filePath = path.join(stellaAppDir, KEYCHAIN_FALLBACK_FILE);
    let entries = {};
    try {
        const parsed = /** @type {any} */ (readPrivateJsonValueSync(filePath));
        if (parsed?.version === 1 && parsed.entries && typeof parsed.entries === "object") {
            entries = parsed.entries;
        }
    }
    catch {
        entries = {};
    }
    const key = `${target.service}\u0000${target.account}`;
    const scope = `${KEYCHAIN_SCOPE_PREFIX}:${target.service}:${target.account}`;
    entries[key] = {
        service: target.service,
        account: target.account,
        valueProtected: protectValue(scope, value),
        updatedAt: serverNow(),
    };
    writePrivateFileSync(filePath, JSON.stringify({ version: 1, entries }, null, 2));
};
const fingerprintParams = createSecretFingerprintParams(() => randomInt(0, 2 ** 32) / 2 ** 32);
const scrubSecret = (text, secret, known = EMPTY_SECRET_FINGERPRINTS) => {
    let scrubbed = secret ? text.split(secret).join(SECRET_REDACTION_MARK) : text;
    if (secret) {
        scrubbed = redactSecretFingerprints(scrubbed, fingerprintSecrets([secret], fingerprintParams));
    }
    return redactSensitiveText(redactSecretFingerprints(scrubbed, known));
};
const POSIX_SECRET_REFERENCE = {
    unquoted: `"$${COMMAND_SECRET_ENV_VAR}"`,
    double: `$${COMMAND_SECRET_ENV_VAR}`,
    single: `'"$${COMMAND_SECRET_ENV_VAR}"'`,
};
export const resolveSecretCommand = (command, placeholder) => {
    const marker = placeholder || COMMAND_PLACEHOLDER;
    if (process.platform === "win32") {
        return {
            ok: true,
            command: command.split(marker).join(`%${COMMAND_SECRET_ENV_VAR}%`),
        };
    }
    let state = "unquoted";
    let output = "";
    let index = 0;
    while (index < command.length) {
        if (command.startsWith(marker, index)) {
            output += POSIX_SECRET_REFERENCE[state];
            index += marker.length;
            continue;
        }
        const character = command[index];
        if (state !== "single" && character === "\\" && index + 1 < command.length) {
            output += character + command[index + 1];
            index += 2;
            continue;
        }
        if (state === "unquoted" && character === "'") {
            state = "single";
        }
        else if (state === "single" && character === "'") {
            state = "unquoted";
        }
        else if (state === "unquoted" && character === '"') {
            state = "double";
        }
        else if (state === "double" && character === '"') {
            state = "unquoted";
        }
        output += character;
        index += 1;
    }
    if (state !== "unquoted") {
        return {
            ok: false,
            error: `That command's ${state === "single" ? "single" : "double"} quotes are unbalanced, so ${marker} could not be placed where it would expand. Fix the quoting, or leave ${marker} outside quotes.`,
        };
    }
    return { ok: true, command: output };
};
const runSecretCommand = async ({ resolved, cwd, secret }) => {
    const shellPath = process.platform === "win32"
        ? process.env.ComSpec || "cmd.exe"
        : process.env.SHELL || "/bin/sh";
    const shellArgs = process.platform === "win32"
        ? ["/d", "/s", "/c", resolved]
        : ["-c", resolved];
    return await new Promise((resolve) => {
        let output = "";
        let settled = false;
        const child = spawn(shellPath, shellArgs, {
            cwd: cwd && path.isAbsolute(cwd) ? cwd : undefined,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            env: { ...process.env, [COMMAND_SECRET_ENV_VAR]: secret },
        });
        const append = (chunk) => {
            if (output.length >= COMMAND_OUTPUT_LIMIT) {
                return;
            }
            output += String(chunk).slice(0, COMMAND_OUTPUT_LIMIT - output.length);
        };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
        const finish = (result) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            finish({ ok: false, status: null, output, timedOut: true });
        }, COMMAND_TIMEOUT_MS);
        timer.unref?.();
        child.on("error", (error) => {
            finish({ ok: false, status: null, output: error.message, timedOut: false });
        });
        child.on("close", (code) => {
            finish({ ok: code === 0, status: code, output, timedOut: false });
        });
    });
};
const storeInMacosKeychain = async ({ service, account, value }) => await new Promise((resolve) => {
    const child = spawn("/usr/bin/security", ["add-generic-password", "-U", "-s", service, "-a", account, "-w"], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    let failure = "";
    child.stderr?.on("data", (chunk) => {
        failure += String(chunk).slice(0, 500);
    });
    child.on("error", (error) => resolve({ ok: false, failure: error.message }));
    child.on("close", (code) => resolve(code === 0 ? { ok: true, failure: "" } : { ok: false, failure }));
    // Its exit status reports a failure; a write to a helper that already
    // exited must not become an uncaught exception in the main process.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(`${value}\n${value}\n`);
});
const CLOUD_OUTBOX_FILE = "user-ask-cloud-outbox.json";
const CLOUD_OUTBOX_RETRY_MS = 15_000;
const CLOUD_OUTBOX_MAX_AGE_MS = 2 * 60 * 60_000;
const cloudPublishSettled = (response) => Boolean(response &&
    (response.ok ||
        (response.status >= 400 &&
            response.status < 500 &&
            response.status !== 401 &&
            response.status !== 408 &&
            response.status !== 429)));
/** The account a token is for. Null for a guest, and without one. */
export const SIGNED_OUT_NOTE = "Stella closed this question because the account this work belongs to was signed out on this computer. Nobody answered it: it is neither a yes nor a no. Don't act as if it was answered; ask again once that account is signed in.";
const OTHER_ACCOUNT_NOTE = "Stella closed this question because another Stella account signed in on this computer. Nobody answered it: it is neither a yes nor a no. Don't act as if it was answered; ask again once the account this work belongs to is signed in.";
export class UserAskService {
    options;
    /** The account signed in now. */
    account = null;
    asks = new Map();
    cloudOutbox = null;
    cloudOutboxTimer = null;
    cloudOutboxExpiryTimer = null;
    cloudOutboxSaveScheduled = false;
    cloudOutboxFlushing = null;
    authState = "unknown";
    pending = new PendingRequestStore();
    backend = null;
    presenceWatch = null;
    remoteWatchStop = null;
    remotePollTimer = null;
    remoteLive = false;
    claiming = new Set();
    fingerprintCache = null;
    retainedFingerprints = EMPTY_SECRET_FINGERPRINTS;
    saved;
    sync;
    mirrorStarted = false;
    mirrored = new Map();
    mirroredNotified = new Map();
    mirrorRefreshing = null;
    preAsks = new Map();
    hybridPinStore = null;
    constructor(options) {
        this.options = options;
        this.saved = new SavedSecureValues(() => this.options.getStellaAppDir() ?? null);
        this.sync = new SavedValuesSync({
            saved: this.saved,
            getDataDir: () => this.options.getStellaAppDir() ?? null,
            getDeviceId: () => this.options.getDeviceId() ?? null,
            getBackendUrl: () => this.options.getBackendUrl?.() ?? null,
            getAuthToken: async (request) => (await this.options.getAuthToken?.(request)) ?? null,
            log: (event, detail) => this.options.log?.(event, detail),
            onSyncedChange: () => {
                this.fingerprintCache = null;
            },
            onStatus: (status) => userAskSecureValuesSyncChanged.broadcast(this.options.getAllWindows(), status),
            getReleaseLog: () => this.releaseLog(),
        });
    }
    listOpenAsks() {
        return [...this.asks.values()]
            .map((record) => record.ask)
            .filter((ask) => userAskIsOpen(ask.state))
            .concat([...this.mirrored.values()])
            .sort((left, right) => left.createdAt - right.createdAt);
    }
    startMirror() {
        this.mirrorStarted = true;
        this.sync.start();
        this.loadCloudOutbox();
        void this.bootstrapMirrorSync();
    }
    async bootstrapMirrorSync() {
        const backendUrl = this.options.getBackendUrl?.();
        if (!backendUrl) {
            this.authState = "signed_out";
            this.scheduleSignedOutOutboxExpiry();
            return;
        }
        let token = null;
        try {
            token = (await this.options.getAuthToken?.()) ?? null;
        }
        catch {
            if (this.loadCloudOutbox().size > 0) {
                this.scheduleCloudOutboxFlush(CLOUD_OUTBOX_RETRY_MS);
            }
            if (this.asks.size > 0) {
                this.armRemotePollTimer();
            }
            return;
        }
        if (!token) {
            this.authState = "signed_out";
            this.scheduleSignedOutOutboxExpiry();
            return;
        }
        this.authState = "signed_in";
        this.clearOutboxExpiryTimer();
        this.startRemoteAnswerSync();
        void this.refreshMirror();
        if (this.loadCloudOutbox().size > 0) {
            this.scheduleCloudOutboxFlush(0);
        }
    }
    noteAuthToken(token) {
        this.authState = token ? "signed_in" : "signed_out";
        this.account = accountOf(token);
        if (this.account) {
            this.closeOtherAccountsAsks();
        }
        this.backend?.lease.noteAuthToken(token ?? null);
        this.sync.noteAuthToken(token ?? null);
        if (!this.mirrorStarted) {
            if (!token) {
                this.scheduleSignedOutOutboxExpiry();
            }
            else {
                this.clearOutboxExpiryTimer();
            }
            return;
        }
        if (!token) {
            if (this.cloudOutboxTimer) {
                clearTimeout(this.cloudOutboxTimer);
                this.cloudOutboxTimer = null;
            }
            if (this.asks.size === 0) {
                this.stopRemoteAnswerSync();
            }
            else if (this.remotePollTimer) {
                clearInterval(this.remotePollTimer);
                this.remotePollTimer = null;
            }
            for (const askId of [...this.mirrored.keys()]) {
                this.dropMirrored(askId, "canceled");
            }
            this.pruneExpiredOutbox();
            this.scheduleSignedOutOutboxExpiry();
            return;
        }
        this.clearOutboxExpiryTimer();
        this.startRemoteAnswerSync();
        void this.refreshMirror();
        if (this.loadCloudOutbox().size > 0) {
            this.scheduleCloudOutboxFlush(0);
        }
    }
    async refreshMirror() {
        if (this.mirrorRefreshing) {
            return await this.mirrorRefreshing;
        }
        this.mirrorRefreshing = (async () => {
            const response = await this.cloudRequest(CLOUD_ASKS_PATH, { method: "GET" });
            if (!response || !response.ok) {
                return;
            }
            const body = await response.json().catch(() => null);
            if (typeof body?.notifications === "boolean") {
                this.storeAskNotifications(body.notifications);
            }
            if (body && Array.isArray(body.open)) {
                this.applyMirror(body.open);
            }
        })().finally(() => {
            this.mirrorRefreshing = null;
        });
        return await this.mirrorRefreshing;
    }
    applyMirror(rows) {
        if (!this.mirrorStarted || !Array.isArray(rows)) {
            return;
        }
        const deviceId = this.options.getDeviceId() ?? "";
        const seen = new Set();
        for (const row of rows) {
            const ask = mirroredAskOf(row);
            if (!ask || this.asks.has(ask.askId)) {
                continue;
            }
            if (deviceId && ask.originDeviceId === deviceId) {
                this.closeOrphanedOwnAsk(ask.askId);
                continue;
            }
            if (!userAskShowsOn(ask, deviceId || undefined)) {
                continue;
            }
            seen.add(ask.askId);
            const current = this.mirrored.get(ask.askId);
            if (current && current.revision >= ask.revision) {
                continue;
            }
            this.mirrored.set(ask.askId, ask);
            (current ? userAskUpdated : userAskOpened).broadcast(this.options.getAllWindows(), ask);
            if (!current) {
                this.notifyMirrored(ask);
            }
        }
        for (const askId of [...this.mirrored.keys()]) {
            if (!seen.has(askId)) {
                this.dropMirrored(askId, "answered");
            }
        }
    }
    dropMirrored(askId, state) {
        if (!this.mirrored.delete(askId)) {
            return;
        }
        clearTimeout(this.mirroredNotified.get(askId));
        this.mirroredNotified.delete(askId);
        userAskClosed.broadcast(this.options.getAllWindows(), { askId, state });
    }
    notifyMirrored(ask) {
        if (this.mirroredNotified.has(ask.askId)) {
            return;
        }
        const delay = ask.originDeviceId === USER_ASK_CLOUD_ORIGIN_DEVICE_ID ? 0 : OTHER_COMPUTER_BANNER_DELAY_MS;
        const timer = setTimeout(() => {
            const current = this.mirrored.get(ask.askId);
            if (current && !this.userAtWindow()) {
                this.showAskBanner(current, "mirrored");
            }
        }, delay);
        timer.unref?.();
        this.mirroredNotified.set(ask.askId, timer);
    }
    userAtWindow() {
        const windowManager = this.options.notificationContext?.state?.windowManager;
        return Boolean(windowManager?.isWindowVisible() && windowManager.isWindowFocused());
    }
    showAskBanner(ask, reason) {
        if (!this.askNotificationsEnabled()) {
            this.options.log?.("user_ask_banner", { askId: ask.askId, tier: ask.tier, reason, shown: false, notifications: "off" });
            return;
        }
        const detail = ask.detail;
        const who = typeof ask.agentLabel === "string" && ask.agentLabel.trim() ? ask.agentLabel.trim() : "Stella";
        const urgent = ask.tier === "urgent";
        const shown = showStellaNotification(this.options.notificationContext, {
            title: t(detail.kind === "question" ? "userAsk.notification.needsAnswer" : "userAsk.notification.needsValue", { who }),
            body: userAskTitleOf(detail),
            silent: !urgent,
            urgency: urgent ? "critical" : "normal",
        });
        this.options.log?.("user_ask_banner", { askId: ask.askId, tier: ask.tier, reason, shown });
    }
    watchPresence() {
        const window = this.options.notificationContext?.state?.windowManager?.getFullWindow?.() ?? null;
        if (!window || window.isDestroyed()) {
            this.userLeft();
            return;
        }
        if (this.presenceWatch?.window === window) {
            return;
        }
        this.stopPresenceWatch();
        const onAway = () => this.userLeft();
        for (const event of AWAY_EVENTS) {
            window.on(event, onAway);
        }
        this.presenceWatch = { window, onAway };
    }
    stopPresenceWatch() {
        const watch = this.presenceWatch;
        if (!watch) {
            return;
        }
        this.presenceWatch = null;
        for (const event of AWAY_EVENTS) {
            watch.window.off(event, watch.onAway);
        }
    }
    userLeft() {
        this.stopPresenceWatch();
        for (const record of this.asks.values()) {
            if (!record.watchingPresence || record.ask.state !== "pending") {
                continue;
            }
            record.watchingPresence = false;
            this.showAskBanner(record.ask, "away");
            if (userAskComputerBound(record.ask.detail)) {
                this.options.log?.("user_ask_push", { askId: record.ask.askId, reason: "away", outcome: "computer_bound" });
                continue;
            }
            void this.tellCloudUserAway(record.ask.askId);
        }
    }
    stopWatchingPresence(record) {
        record.watchingPresence = false;
        if (![...this.asks.values()].some((entry) => entry.watchingPresence)) {
            this.stopPresenceWatch();
        }
    }
    buildMirroredAnswer(ask, payload) {
        if (payload?.kind === "questions") {
            return {
                kind: "questions",
                responses: validateUserAskResponses(ask.detail, payload.responses),
            };
        }
        const detail = ask.detail;
        if (payload?.kind !== "fields" || !Array.isArray(payload.fields) || detail.kind !== "secure_input") {
            throw new Error("That answer does not match the ask.");
        }
        const fields = [];
        for (const entry of payload.fields) {
            const fieldId = typeof entry?.fieldId === "string" ? entry.fieldId : "";
            const field = detail.fields.find((candidate) => candidate.id === fieldId);
            if (!field) {
                continue;
            }
            if (entry.kind === "sealed") {
                fields.push({ fieldId, kind: "sealed", sealed: entry.sealed });
                continue;
            }
            const value = typeof entry.value === "string" ? entry.value : "";
            if (!value) {
                continue;
            }
            fields.push(field.sensitive
                ? {
                    fieldId,
                    kind: "sealed",
                    sealed: sealUserAskValue({
                        askId: ask.askId,
                        fieldId,
                        value,
                        recipientKey: ask.recipientKey,
                        ...(ask.originDeviceId === USER_ASK_CLOUD_ORIGIN_DEVICE_ID
                            ? {}
                            : { ratchet: { peer: ask.originDeviceId, peers: this.hybridPeers() } }),
                    }),
                }
                : { fieldId, kind: "plain", value });
        }
        const note = normalizeUserAskNote(payload.note);
        return {
            kind: "fields",
            fields,
            ...(typeof payload.remember === "boolean" ? { remember: payload.remember } : {}),
            ...(note ? { note } : {}),
        };
    }
    async postMirroredAnswer(ask, answer) {
        const deviceId = this.options.getDeviceId() ?? "";
        const response = await this.cloudRequest(`${CLOUD_ASKS_PATH}/${encodeURIComponent(ask.askId)}/answer`, {
            method: "POST",
            body: JSON.stringify({
                ...answer,
                askId: ask.askId,
                revision: ask.revision,
                ...(deviceId ? { answeredOnDeviceId: deviceId } : {}),
            }),
        });
        if (!response) {
            return { ok: false, status: 0, error: "Stella couldn't reach the cloud to send that answer." };
        }
        if (response.ok) {
            return { ok: true, status: response.status };
        }
        const body = await response.json().catch(() => null);
        return {
            ok: false,
            status: response.status,
            error: typeof body?.error === "string" ? body.error : "That answer could not be sent.",
        };
    }
    async answerMirrored(askId, payload) {
        let ask = this.mirrored.get(askId);
        let answer;
        try {
            answer = this.buildMirroredAnswer(ask, payload);
        }
        catch (error) {
            return { ok: false, error: error?.message || "That answer could not be accepted." };
        }
        let result = await this.postMirroredAnswer(ask, answer);
        if (!result.ok && result.status === 409) {
            await this.refreshMirror();
            ask = this.mirrored.get(askId);
            if (!ask) {
                return { ok: false, error: "That ask was already answered somewhere else." };
            }
            result = await this.postMirroredAnswer(ask, answer);
        }
        if (!result.ok) {
            return { ok: false, error: result.error };
        }
        this.dropMirrored(askId, "answered");
        await this.rememberCloudAnswer(ask, payload, answer).catch((error) => {
            this.options.log?.("user-ask-cloud-save-failed", { message: error?.message ?? String(error) });
        });
        return { ok: true };
    }
    async rememberCloudAnswer(ask, payload, answer) {
        const detail = ask?.detail;
        const service = normalizeSavedValuePart(detail?.save?.service);
        if (ask?.originDeviceId !== USER_ASK_CLOUD_ORIGIN_DEVICE_ID ||
            detail?.kind !== "secure_input" ||
            !service ||
            answer.remember === false) {
            return;
        }
        const values = {};
        for (const entry of payload.fields) {
            if (entry?.kind !== "sealed" && typeof entry?.value === "string" && entry.value) {
                values[entry.fieldId] = entry.value;
            }
        }
        const keep = detail.fields
            .filter((field) => values[field.id] && userAskFieldIsRememberable(field))
            .map((field) => ({ field, value: values[field.id] }));
        if (!keep.some(({ field }) => field.sensitive)) {
            return;
        }
        const account = usableAccount(service, detail.save.account) ||
            usableAccount(service, accountFromAnswer(detail.fields, values));
        const existing = this.existingRecordFor(await this.saved.findMatches(service, ""), account);
        await this.saved.save({
            ...(existing ? { existingId: existing } : {}),
            service,
            account,
            fields: keep,
        });
    }
    async cancelMirrored(askId, reason) {
        const response = await this.cloudRequest(`${CLOUD_ASKS_PATH}/${encodeURIComponent(askId)}/cancel`, {
            method: "POST",
            body: JSON.stringify(reason ? { reason } : {}),
        });
        if (!response?.ok) {
            return { ok: false, error: "Stella couldn't reach the cloud to dismiss that ask." };
        }
        this.dropMirrored(askId, "canceled");
        return { ok: true };
    }
    cardResultsPath() {
        return path.join(this.options.getStellaAppDir() ?? process.cwd(), CARD_RESULTS_FILE);
    }
    listCardResults() {
        if (!this.cardResults) {
            try {
                const parsed = JSON.parse(fs.readFileSync(this.cardResultsPath(), "utf8"));
                this.cardResults = Array.isArray(parsed?.results) ? parsed.results.filter((entry) => typeof entry?.cardId === "string" && actionCardResultOf(entry.result)) : [];
            }
            catch {
                this.cardResults = [];
            }
        }
        return this.cardResults;
    }
    /** A task reported what happened after a card was approved (paid, sent, done, failed): the card's record becomes the receipt. */
    noteCardResult(cardId, input) {
        const result = actionCardResultOf(input);
        if (typeof cardId !== "string" || !cardId || !result) {
            return;
        }
        this.cardResults = [...this.listCardResults().filter((entry) => entry.cardId !== cardId), { cardId, result }].slice(-CARD_RESULTS_LIMIT);
        try {
            fs.mkdirSync(path.dirname(this.cardResultsPath()), { recursive: true });
            fs.writeFileSync(this.cardResultsPath(), JSON.stringify({ version: 1, results: this.cardResults }));
        }
        catch { }
        userAskCardResult.broadcast(this.options.getAllWindows(), { cardId, result });
        const known = this.listCardRecords().find((entry) => entry.record.cardId === cardId);
        if (known) {
            this.publishCardRecord(known.conversationId, { ...known.record, result }, known.account);
        }
    }
    /** The conversation keeps answered cards too, so the record shows on the user's other devices. */
    publishCardRecord(conversationId, record, account) {
        const baseUrl = this.options.getBackendUrl?.();
        if (!baseUrl || !account) return;
        // This outlives the question. Check the actual sign-in on every attempt, including a retry after refresh.
        const client = new BackendClient({
            baseUrl,
            getToken: async (options) => {
                const token = await this.options.getAuthToken?.(options);
                if (accountOf(token) !== account) throw new Error(OTHER_ACCOUNT_MESSAGE);
                return token ?? null;
            },
        });
        void client.call("conversations.publishActionCard", { conversationId, record })
            .catch((error) => this.options.log?.("user_ask_card_publish_failed", { message: error instanceof Error ? error.message : String(error) }))
            .finally(() => client.dispose());
    }
    cardRecordsPath() {
        return path.join(this.options.getStellaAppDir() ?? process.cwd(), CARD_RECORDS_FILE);
    }
    listCardRecords() {
        if (!this.cardRecords) {
            try {
                const parsed = JSON.parse(fs.readFileSync(this.cardRecordsPath(), "utf8"));
                this.cardRecords = Array.isArray(parsed?.records) ? parsed.records.filter((entry) => typeof entry?.conversationId === "string" && isActionCardRecord(entry.record)) : [];
            }
            catch {
                this.cardRecords = [];
            }
        }
        return this.cardRecords;
    }
    /** An answered card's record, kept here because the task that asked writes its events to its own thread. */
    noteCardRecord(conversationId, record, account) {
        if (typeof conversationId !== "string" || !conversationId || !isActionCardRecord(record)) {
            return;
        }
        this.cardRecords = [...this.listCardRecords().filter((entry) => entry.record.cardId !== record.cardId), { conversationId, record, account }].slice(-CARD_RECORDS_LIMIT);
        try {
            fs.mkdirSync(path.dirname(this.cardRecordsPath()), { recursive: true });
            fs.writeFileSync(this.cardRecordsPath(), JSON.stringify({ version: 1, records: this.cardRecords }));
        }
        catch { }
        userAskCardRecord.broadcast(this.options.getAllWindows(), { conversationId, record });
        this.publishCardRecord(conversationId, record, account);
    }
    async askUser(request) {
        if (this.fromAnotherAccount(request)) return this.stoppedBeforeAsking(OTHER_ACCOUNT_NOTE);
        if (request?.cardRecord) {
            this.noteCardRecord(request.conversationId, request.cardRecord, request.workAccount ?? this.account);
            return { outcome: "canceled", askId: "", at: serverNow(), note: "" };
        }
        if (request?.cardResult) {
            this.noteCardResult(request.cardResult.cardId, request.cardResult.result);
            return { outcome: "canceled", askId: "", at: serverNow(), note: "" };
        }
        const blocking = request.blocking === true;
        const timeoutMs = blocking ? null : clampUserAskTimeoutMs(request.timeoutMs);
        const questions = normalizeUserAskQuestions({ questions: request.questions ?? [] })
            .map(({ defaultChoiceId, ...question }) => blocking || !defaultChoiceId ? question : { ...question, defaultChoiceId });
        if (questions.length === 0) {
            throw new Error("An ask needs at least one question.");
        }
        const card = request.card ? normalizeActionCard(request.card) : null;
        return await this.open({
            request,
            blocking,
            timeoutMs,
            kind: "question",
            detail: {
                kind: "question",
                questions,
                ...(request.computerBound === true ? { computerBound: true } : {}),
                ...(card ? { card } : {}),
            },
        });
    }
    async requestSecureInput(request) {
        const fields = request.fields ?? [];
        const save = normalizeSaveRequest(request.save);
        let replaceId = "";
        let prefill = null;
        if (save?.service) {
            const { exact, close } = await this.saved.findCandidates(save.service, save.account);
            if (save.replace) {
                replaceId = exact[0]?.id ?? "";
            }
            else {
                let found = await this.findSaved(save, fields, exact.length > 0 ? exact : close, request);
                if (!found?.whole &&
                    request.savedOnly !== true &&
                    fields.some((field) => userAskFieldIsRememberable(field)) &&
                    this.sync.canUnlock()) {
                    const stopped = await this.whilePreAsking(request, async (signal) => {
                        const unlocked = await this.sync.unlockFor(save.service, signal);
                        if (unlocked === "unlocked" && !signal.aborted) {
                            const again = await this.saved.findCandidates(save.service, save.account);
                            found = await this.findSaved(save, fields, again.exact.length > 0 ? again.exact : again.close, request);
                        }
                        return signal.aborted && (typeof signal.reason === "string" ? signal.reason : true);
                    });
                    if (stopped) {
                        return this.stoppedBeforeAsking(stopped === true ? undefined : stopped);
                    }
                }
                if (found?.whole) {
                    return found.whole;
                }
                prefill = found?.partial ?? null;
            }
        }
        if (request.savedOnly === true) {
            const elsewhere = save?.service ? this.sync.elsewhere() : null;
            if (elsewhere && request.screening !== true) {
                this.sync.noteMissed(save.service);
            }
            return {
                outcome: "not_saved",
                savedHere: await this.savedSummaries(),
                ...(elsewhere ? { elsewhere } : {}),
            };
        }
        const askFields = prefill ? fields.filter((field) => !prefill.covered.includes(field.id)) : fields;
        const label = save ? savedValueLabel(save.service, save.account) || request.purpose : "";
        return await this.open({
            request,
            blocking: true,
            timeoutMs: null,
            kind: "secure_input",
            detail: {
                kind: "secure_input",
                purpose: request.purpose,
                ...(request.detail ? { detail: request.detail } : {}),
                fields: askFields,
                ...(request.computerBound === true ? { computerBound: true } : {}),
                ...(save
                    ? {
                        save: {
                            service: save.service,
                            ...(save.account ? { account: save.account } : {}),
                            label: prefill ? prefill.label : label,
                            ...(replaceId ? { replacing: true } : {}),
                            ...(prefill ? { usingSaved: true } : {}),
                        },
                    }
                    : {}),
            },
            saveContext: save ? { ...save, replaceId, ...(prefill ? { prefill } : {}) } : null,
        });
    }
    /** Another account is signed in than the one whose work asks (runtime work-accounts.ts). */
    fromAnotherAccount(request) {
        return Boolean(request?.workAccount && this.account && request.workAccount !== this.account);
    }
    async whilePreAsking(request, run) {
        const toolCallId = typeof request.toolCallId === "string" ? request.toolCallId : "";
        const entry = {
            conversationId: typeof request.conversationId === "string" ? request.conversationId : "",
            controller: new AbortController(),
            account: request.workAccount ?? this.account,
        };
        if (this.fromAnotherAccount(request)) {
            entry.controller.abort(OTHER_ACCOUNT_NOTE);
        }
        const key = toolCallId || randomUUID();
        this.preAsks.set(key, entry);
        try {
            return await run(entry.controller.signal);
        }
        finally {
            if (this.preAsks.get(key) === entry) {
                this.preAsks.delete(key);
            }
        }
    }
    stoppedBeforeAsking(note = "The run was stopped before the user answered.") {
        return { outcome: "canceled", askId: "", at: serverNow(), note };
    }
    async releaseSaved(params) {
        const releaseId = typeof params?.releaseId === "string" ? params.releaseId.slice(0, 128) : "";
        const recipientKey = params?.recipientKey;
        const fields = Array.isArray(params?.fields)
            ? params.fields
                .filter((field) => field && typeof field.id === "string" && typeof field.label === "string")
                .map((field) => ({
                id: field.id.slice(0, 64),
                label: field.label.slice(0, 200),
                type: typeof field.type === "string" ? field.type : "text",
                sensitive: field.sensitive === true,
                ...(field.optional === true ? { optional: true } : {}),
            }))
            : [];
        const save = normalizeSaveRequest({ service: params?.service, account: params?.account });
        if (!releaseId || !save?.service || fields.length === 0 || !canSealUserAskValue(recipientKey)) {
            throw new Error("That request for a saved value is malformed.");
        }
        const owner = {
            ...(typeof params.threadId === "string" && params.threadId ? { agentId: params.threadId } : {}),
            ...(typeof params.conversationId === "string" && params.conversationId ? { conversationId: params.conversationId } : {}),
        };
        const { exact, close } = await this.saved.findCandidates(save.service, save.account);
        if (exact.length === 0 && close.length === 0 && this.sync.elsewhere()) {
            // Not an answer: the cloud asks the next computer, and says none was online rather than nothing is saved.
            throw new Error("This computer hasn't been let in to the user's saved values.");
        }
        let found;
        try {
            found = await this.findSaved(save, fields, exact.length > 0 ? exact : close, owner);
        }
        catch (error) {
            return {
                found: false,
                reason: "not_saved",
                savedHere: await this.savedSummaries(),
                message: error instanceof Error ? error.message : String(error),
            };
        }
        if (!found?.whole) {
            return { found: false, reason: "not_saved", savedHere: await this.savedSummaries() };
        }
        const whole = found.whole;
        const taskName = typeof params.taskName === "string" ? params.taskName.trim().slice(0, 240) : "";
        const use = {
            at: serverNow(),
            label: whole.saved.label,
            service: whole.saved.service || save.service,
            ...(taskName ? { taskName } : {}),
        };
        if (this.releasesInLastHour() >= RELEASES_PER_HOUR) {
            this.logRelease({ ...use, refused: true });
            return { found: false, reason: "limit", savedHere: [] };
        }
        const requester = ownerOfRequest(owner);
        const sealed = {};
        for (const field of fields) {
            let value = whole.values?.[field.id];
            const handle = whole.handles?.[field.id];
            if (value === undefined && handle) {
                const resolved = await this.saved.resolve(handle, requester);
                value = resolved.ok ? resolved.value : undefined;
            }
            if (typeof value !== "string") {
                if (field.optional === true) {
                    continue;
                }
                return { found: false, reason: "not_saved", savedHere: await this.savedSummaries() };
            }
            sealed[field.id] = sealUserAskValue({
                askId: releaseId,
                fieldId: field.id,
                value,
                recipientKey,
            });
        }
        const { label, account, savedAt, service, askedService } = whole.saved;
        this.logRelease(use);
        return {
            found: true,
            sealed,
            saved: {
                label,
                ...(account ? { account } : {}),
                savedAt,
                ...(service ? { service, askedService } : {}),
            },
            deviceId: this.options.getDeviceId() ?? "",
        };
    }
    hybridPins() {
        const dir = this.options.getStellaAppDir();
        if (!dir) {
            throw new Error("Stella can't read which devices sent post-quantum keys before, so the value was not sent.");
        }
        const file = path.join(dir, HYBRID_PEERS_FILE);
        const server = hybridPinServer(this.options.getBackendUrl?.() ?? "");
        if (this.hybridPinStore?.file !== file) {
            let pins = new Set();
            let strict = false;
            if (fs.existsSync(file)) {
                try {
                    const parsed = /** @type {any} */ (readPrivateJsonValueSync(file));
                    if (parsed?.v === 2 && Array.isArray(parsed.pins)) {
                        pins = new Set(parsed.pins.filter((pin) => typeof pin === "string"));
                        strict = parsed.strict === true;
                    }
                    else if (parsed?.v === 1 && Array.isArray(parsed.peers)) {
                        pins = new Set(parsed.peers
                            .filter((peer) => typeof peer === "string" && peer)
                            .map((peer) => hybridPinKey({ server, peer, purpose: "user-ask" })));
                    }
                    else {
                        strict = true;
                    }
                }
                catch {
                    strict = true;
                }
                if (strict) {
                    try {
                        writePrivateFileSync(file, JSON.stringify({ v: 2, pins: [...pins].sort(), strict: true }, null, 2));
                    }
                    catch { }
                }
            }
            this.hybridPinStore = { file, pins, strict };
        }
        return { store: this.hybridPinStore, server };
    }
    hybridPeers() {
        return {
            has: (peer) => {
                const { store, server } = this.hybridPins();
                return store.strict || store.pins.has(hybridPinKey({ server, peer, purpose: "user-ask" }));
            },
            add: (peer) => {
                const { store, server } = this.hybridPins();
                const pin = hybridPinKey({ server, peer, purpose: "user-ask" });
                if (!peer || store.strict || store.pins.has(pin)) {
                    return;
                }
                const next = new Set(store.pins).add(pin);
                writePrivateFileSync(store.file, JSON.stringify({ v: 2, pins: [...next].sort() }, null, 2));
                store.pins = next;
            },
        };
    }
    syncedFlag() {
        return this.sync.getStatus().standing === "member" ? { synced: true } : {};
    }
    releaseLogPath() {
        const dir = this.options.getStellaAppDir();
        return dir ? path.join(dir, RELEASE_LOG_FILE) : null;
    }
    releaseLog() {
        const file = this.releaseLogPath();
        if (!file) {
            return [];
        }
        try {
            const stored = /** @type {any} */ (readPrivateJsonValueSync(file));
            return Array.isArray(stored?.entries) ? stored.entries.slice(0, RELEASE_LOG_LIMIT) : [];
        }
        catch {
            return [];
        }
    }
    releasesInLastHour() {
        const now = serverNow();
        return this.releaseLog().filter((entry) => !entry.refused && savedAgeMs(entry.at, now) <= 60 * 60_000).length;
    }
    logRelease(entry) {
        const file = this.releaseLogPath();
        if (!file) {
            return;
        }
        const entries = [entry, ...this.releaseLog()].slice(0, RELEASE_LOG_LIMIT);
        writePrivateFileSync(file, JSON.stringify({ v: 1, entries }, null, 2));
        this.sync.noteReleaseLogChanged();
    }
    async savedSummaries() {
        return (await this.saved.list()).slice(0, SAVED_SUMMARY_LIMIT).map((entry) => ({
            service: entry.service || entry.label,
            ...(usableAccount(entry.service, entry.account) ? { account: entry.account } : {}),
            fields: entry.fieldLabels,
        }));
    }
    async savedFieldsFor(entry, fields) {
        const stored = await this.saved.readValues(entry);
        if (!stored) {
            return null;
        }
        const values = {};
        const handles = {};
        const covered = [];
        const missing = [];
        const matched = matchSavedFields(/** @type {import("@stella/contracts/saved-values").SavedValueField[]} */ (entry.fields), fields);
        for (const field of fields) {
            const savedField = matched.get(field.id) ?? null;
            const value = savedField ? stored[savedField.id] : undefined;
            if (!savedField ||
                typeof value !== "string" ||
                savedField.sensitive !== field.sensitive ||
                (field.sensitive && !savedField.handle)) {
                if (field.optional !== true) {
                    missing.push(field.id);
                }
                continue;
            }
            if (field.sensitive) {
                handles[field.id] = savedField.handle;
            }
            else {
                values[field.id] = value;
            }
            covered.push(field.id);
        }
        return handlesAreDistinct(handles) ? { values, handles, covered, missing } : null;
    }
    async findSaved(save, fields, matches, request) {
        if (matches.length === 0) {
            return null;
        }
        const owner = ownerOfRequest(request);
        const whole = [];
        let partial = null;
        for (const entry of matches) {
            const answer = await this.savedFieldsFor(entry, fields);
            if (!answer || answer.covered.length === 0) {
                continue;
            }
            if (answer.missing.length === 0) {
                whole.push({ entry, answer });
            }
            else if (!partial && answer.covered.some((id) => fields.find((field) => field.id === id)?.sensitive)) {
                partial = { entry, answer };
            }
        }
        const accounts = [...new Set(whole.map(({ entry }) => usableAccount(entry.service, entry.account).toLowerCase() || entry.label))];
        if (accounts.length > 1 && !save.account) {
            throw new Error(`Several saved values for ${save.service} are on this computer, for different accounts (${accounts.join(", ")}). Call request_secure_input again with account set to the one you need, or with a new account to ask for a different one.`);
        }
        const chosen = whole[0] ?? partial;
        if (!chosen) {
            return null;
        }
        const { entry, answer } = chosen;
        const readable = await this.readableOrHandles(answer.values, fields, owner);
        const handles = { ...answer.handles, ...readable.handles };
        const asked = savedServiceMatch(entry.service, save.service) === "exact" ? {} : { service: entry.service, askedService: save.service };
        if (whole.length === 0) {
            return {
                partial: {
                    entryId: entry.id,
                    label: entry.label,
                    covered: answer.covered,
                    values: readable.values,
                    handles,
                    asHandles: readable.asHandles,
                    ...(readable.freshUntil ? { freshUntil: readable.freshUntil } : {}),
                    ...asked,
                },
            };
        }
        await this.saved.markUsed(entry.id);
        return {
            whole: {
                outcome: "answered",
                askId: `saved:${entry.id}`,
                ...(Object.keys(readable.values).length > 0 ? { values: readable.values } : {}),
                ...(Object.keys(handles).length > 0 ? { handles } : {}),
                ...(readable.asHandles.length > 0 ? { asHandles: readable.asHandles } : {}),
                ...(readable.freshUntil ? { freshUntil: readable.freshUntil } : {}),
                saved: {
                    label: entry.label,
                    ...(usableAccount(entry.service, entry.account) ? { account: entry.account } : {}),
                    reused: true,
                    remembered: true,
                    savedAt: entry.updatedAt,
                    ...asked,
                    ...this.syncedFlag(),
                },
                answeredAt: serverNow(),
            },
        };
    }
    async readableOrHandles(values, fields, owner) {
        const fingerprints = await this.getSecureValueFingerprints();
        const kept = {};
        const handles = {};
        const asHandles = [];
        let freshUntil = 0;
        for (const [fieldId, value] of Object.entries(values)) {
            const hidden = value &&
                (redactSensitiveText(value) !== value ||
                    redactSecretFingerprints(value, fingerprints) !== value);
            if (!hidden) {
                kept[fieldId] = value;
                continue;
            }
            const field = fields.find((candidate) => candidate.id === fieldId);
            const handle = this.saved.rememberFresh(value, field?.label || fieldId, owner);
            handles[fieldId] = handle;
            asHandles.push(fieldId);
            freshUntil = this.saved.freshExpiresAt(handle) ?? freshUntil;
        }
        return { values: kept, handles, asHandles, ...(freshUntil ? { freshUntil } : {}) };
    }
    async open({ request, blocking, timeoutMs, kind, detail, saveContext = null }) {
        if (this.fromAnotherAccount(request)) {
            return this.stoppedBeforeAsking(OTHER_ACCOUNT_NOTE);
        }
        const askId = randomUUID();
        const createdAt = serverNow();
        const made = kind === "secure_input" ? createUserAskRecipientKey() : null;
        const seal = made && !this.sync.backendSealsHybrid()
            ? { ...made, recipientKey: { algorithm: made.recipientKey.algorithm, keyId: made.recipientKey.keyId, publicKey: made.recipientKey.publicKey } }
            : made;
        const ask = /** @type {import("@stella/contracts/user-ask").UserAsk} */ ({
            schemaVersion: USER_ASK_SCHEMA_VERSION,
            askId,
            kind,
            conversationId: typeof request.conversationId === "string" ? request.conversationId : "",
            threadId: typeof request.agentId === "string" ? request.agentId : "",
            toolCallId: typeof request.toolCallId === "string" ? request.toolCallId : "",
            originDeviceId: this.options.getDeviceId() ?? "",
            revision: 1,
            state: "pending",
            tier: userAskTierFor(kind, blocking),
            blocking,
            ...(timeoutMs === null ? {} : { deadlineAt: createdAt + timeoutMs }),
            expiresAt: createdAt + userAskTtlMs(kind),
            createdAt,
            updatedAt: createdAt,
            detail,
            ...(seal ? { recipientKey: seal.recipientKey } : {}),
        });
        const present = this.userAtWindow();
        const record = {
            ask,
            account: request.workAccount ?? this.account,
            seal,
            saveContext,
            timeoutTimer: null,
            ttlTimer: null,
            present,
            watchingPresence: present,
        };
        this.asks.set(askId, record);
        userAskOpened.broadcast(this.options.getAllWindows(), ask);
        if (present) {
            this.watchPresence();
        }
        else {
            this.showAskBanner(ask, "open");
        }
        void this.publishAsk(ask);
        this.startRemoteAnswerSync();
        const resolution = new Promise((resolve, reject) => {
            const ttlTimer = setTimeout(() => {
                this.expire(askId);
            }, userAskTtlMs(kind));
            ttlTimer.unref?.();
            record.ttlTimer = ttlTimer;
            this.pending.set(askId, { resolve, reject, timeout: ttlTimer });
        });
        if (timeoutMs !== null) {
            const timeoutTimer = setTimeout(() => {
                this.applyDefault(askId);
            }, timeoutMs);
            timeoutTimer.unref?.();
            record.timeoutTimer = timeoutTimer;
        }
        return await resolution;
    }
    applyDefault(askId) {
        const record = this.asks.get(askId);
        if (!record || record.ask.state !== "pending") {
            return;
        }
        this.stopWatchingPresence(record);
        this.updateAsk(askId, { state: "defaulted" });
        this.pending.resolve(askId, userAskDefaultedResolution(askId, record.ask.detail, serverNow()));
    }
    expire(askId) {
        const record = this.asks.get(askId);
        if (!record) {
            return;
        }
        const wasPending = this.pending.has(askId);
        this.closeRecord(askId, "expired");
        if (wasPending) {
            this.pending.resolve(askId, {
                outcome: "expired",
                askId,
                at: serverNow(),
                note: USER_ASK_EXPIRED_NOTE,
            });
        }
    }
    cancel(payload) {
        const askId = typeof payload?.askId === "string" ? payload.askId : "";
        const record = this.asks.get(askId);
        const reason = normalizeUserAskDeclineReason(payload?.reason);
        if (!record && this.mirrored.has(askId)) {
            return this.cancelMirrored(askId, reason);
        }
        if (!record) {
            return { ok: false, error: "That ask is no longer open." };
        }
        const wasPending = this.pending.has(askId);
        this.closeRecord(askId, "canceled", reason);
        if (wasPending) {
            this.pending.resolve(askId, {
                outcome: "declined",
                askId,
                at: serverNow(),
                note: userAskDeclinedNote(reason),
                ...(reason ? { reason } : {}),
            });
        }
        return { ok: true };
    }
    withdraw(payload) {
        const toolCallId = typeof payload?.toolCallId === "string" ? payload.toolCallId : "";
        const conversationId = typeof payload?.conversationId === "string" ? payload.conversationId : "";
        if (!toolCallId) {
            return { ok: false };
        }
        let withdrawn = false;
        const preAsk = this.preAsks.get(toolCallId);
        if (preAsk && (!conversationId || preAsk.conversationId === conversationId)) {
            this.preAsks.delete(toolCallId);
            preAsk.controller.abort();
            withdrawn = true;
        }
        for (const [askId, record] of [...this.asks]) {
            if (record.ask.toolCallId !== toolCallId) {
                continue;
            }
            if (conversationId && record.ask.conversationId !== conversationId) {
                continue;
            }
            const wasPending = this.pending.has(askId);
            this.closeRecord(askId, "canceled");
            if (wasPending) {
                this.pending.resolve(askId, {
                    outcome: "canceled",
                    askId,
                    at: serverNow(),
                    note: "The run was stopped before the user answered.",
                });
            }
            withdrawn = true;
        }
        return { ok: withdrawn };
    }
    /** Whose work this chat holds (runtime work-accounts.ts), for a question asked without a sign-in, as while offline. */
    workAccountOf(conversationId) {
        const dir = this.options.getStellaAppDir();
        try {
            const noted = dir ? /** @type {any} */ (readPrivateJsonValueSync(path.join(dir, "agent", "work-accounts.json"))) : null;
            return typeof noted?.[conversationId] === "string" ? noted[conversationId] : null;
        }
        catch {
            return null;
        }
    }
    /** Another account's questions close unanswered when this one signs in, and nothing of them goes to it. */
    closeOtherAccountsAsks() {
        const others = (/** @type {{ account?: string | null }} */ item) => Boolean(item.account) && item.account !== this.account;
        for (const record of this.asks.values()) {
            record.account ??= this.workAccountOf(record.ask.conversationId);
        }
        for (const [key, preAsk] of [...this.preAsks]) {
            if (others(preAsk)) {
                this.preAsks.delete(key);
                preAsk.controller.abort(OTHER_ACCOUNT_NOTE);
            }
        }
        const outbox = this.loadCloudOutbox();
        const queued = outbox.size;
        for (const [askId, entry] of [...outbox]) {
            if (others(entry)) {
                outbox.delete(askId);
            }
        }
        const closing = [...this.asks].filter(([, record]) => others(record));
        for (const [askId] of closing) {
            const wasPending = this.pending.has(askId);
            this.closeRecord(askId, "canceled");
            outbox.delete(askId);
            if (wasPending) {
                this.pending.resolve(askId, { outcome: "canceled", askId, at: serverNow(), note: OTHER_ACCOUNT_NOTE });
            }
        }
        if (closing.length > 0 || outbox.size !== queued) {
            this.saveCloudOutbox();
        }
    }
    /** @param {string} [note] What the task that asked reads instead of an answer. */
    cancelAll(note) {
        for (const preAsk of this.preAsks.values()) {
            preAsk.controller.abort(note);
        }
        this.preAsks.clear();
        for (const askId of [...this.asks.keys()]) {
            const wasPending = this.pending.has(askId);
            this.closeRecord(askId, "canceled");
            if (wasPending) {
                this.pending.resolve(askId, {
                    outcome: "canceled",
                    askId,
                    at: serverNow(),
                    note: note ?? "Stella was reset before the user answered.",
                });
            }
        }
        if (this.cloudOutboxSaveScheduled) {
            this.saveCloudOutbox();
        }
    }
    async answer(payload) {
        const askId = typeof payload?.askId === "string" ? payload.askId : "";
        const record = this.asks.get(askId);
        if (!record && this.mirrored.has(askId)) {
            return await this.answerMirrored(askId, payload);
        }
        if (!record) {
            return { ok: false, error: "That ask is no longer open." };
        }
        if (!userAskAcceptsAnswer(record.ask.state)) {
            return { ok: false, error: "That ask has already been answered." };
        }
        const late = record.ask.state === "defaulted";
        let answered;
        try {
            answered = await this.buildAnsweredResolution(record, payload, late);
        }
        catch (error) {
            return { ok: false, error: error.message || "That answer could not be accepted." };
        }
        if (!late) {
            this.closeRecord(askId, "answered");
            this.pending.resolve(askId, answered);
            return { ok: true };
        }
        const delivered = await this.deliverLateAnswer(record, answered);
        this.closeRecord(askId, "answered_late");
        if (!delivered.ok) {
            return delivered;
        }
        return { ok: true, late: true };
    }
    async buildAnsweredResolution(record, payload, late) {
        const answeredAt = serverNow();
        const askId = record.ask.askId;
        if (payload?.kind === "questions") {
            const responses = validateUserAskResponses(record.ask.detail, payload.responses);
            return {
                outcome: "answered",
                askId,
                responses,
                answeredAt,
                ...(late ? { late: true } : {}),
            };
        }
        if (payload?.kind !== "fields" || !Array.isArray(payload.fields)) {
            throw new Error("That answer does not match the ask.");
        }
        const detail = record.ask.detail;
        if (detail.kind !== "secure_input") {
            throw new Error("That answer does not match the ask.");
        }
        const values = {};
        const handles = {};
        const collected = [];
        for (const entry of payload.fields) {
            const fieldId = typeof entry?.fieldId === "string" ? entry.fieldId : "";
            const field = detail.fields.find((candidate) => candidate.id === fieldId);
            if (!field) {
                continue;
            }
            const value = entry.kind === "sealed"
                ? openUserAskSealedValue({
                    sealed: entry.sealed,
                    secret: record.seal ?? null,
                    askId,
                    fieldId,
                })
                : typeof entry.value === "string"
                    ? entry.value
                    : "";
            if (!value && field.optional === true) {
                continue;
            }
            collected.push({ field, value });
            if (!field.sensitive) {
                values[fieldId] = value;
            }
        }
        const save = record.saveContext;
        const remember = save !== null && payload.remember !== false;
        const keep = remember
            ? collected.filter(({ field }) => userAskFieldIsRememberable(field))
            : [];
        let savedNote = null;
        if (keep.some(({ field }) => field.sensitive)) {
            const account = save.account || usableAccount(save.service, accountFromAnswer(detail.fields, values));
            const existing = save.replaceId
                ? save.replaceId
                : save.prefill
                    ? save.prefill.entryId
                    : save.service
                        ? this.existingRecordFor(await this.saved.findMatches(save.service, ""), account)
                        : "";
            if (this.asks.get(askId) !== record) {
                throw new Error("That ask is no longer open.");
            }
            const stored = await this.saved.save({
                ...(existing ? { existingId: existing } : {}),
                service: save.service || detail.purpose,
                account,
                fields: keep,
            });
            Object.assign(handles, stored.handles);
            savedNote = {
                label: stored.entry.label,
                ...(stored.entry.account ? { account: stored.entry.account } : {}),
                reused: false,
                remembered: true,
                ...(save.replaceId ? { replaced: true } : {}),
            };
        }
        else if (save?.replaceId && !remember) {
            await this.saved.remove({ id: save.replaceId });
        }
        const shared = sharedHandles(handles);
        const owner = {
            ...(record.ask.threadId ? { threadId: record.ask.threadId } : {}),
            ...(record.ask.conversationId ? { conversationId: record.ask.conversationId } : {}),
        };
        let freshUntil = 0;
        for (const { field, value } of collected) {
            if (!field.sensitive || (handles[field.id] && !shared.has(handles[field.id]))) {
                continue;
            }
            handles[field.id] = this.saved.rememberFresh(value, field.label, owner);
            freshUntil = this.saved.freshExpiresAt(handles[field.id]) ?? freshUntil;
            this.retainedFingerprints = mergeFingerprints(this.retainedFingerprints, fingerprintSecrets([value], fingerprintParams));
        }
        this.fingerprintCache = null;
        const readable = await this.readableOrHandles(values, detail.fields, owner);
        Object.assign(handles, readable.handles);
        if (readable.freshUntil) {
            freshUntil = Math.max(freshUntil, readable.freshUntil);
        }
        if (!savedNote &&
            save &&
            collected.some(({ field }) => field.sensitive && userAskFieldIsRememberable(field))) {
            savedNote = {
                label: savedValueLabel(save.service, save.account) || detail.purpose,
                reused: false,
                remembered: false,
            };
        }
        this.fingerprintCache = null;
        const userNote = normalizeUserAskNote(payload.note);
        const prefill = save?.prefill ?? null;
        const answerValues = prefill ? { ...prefill.values, ...readable.values } : readable.values;
        const answerHandles = prefill ? { ...prefill.handles, ...handles } : handles;
        const answerAsHandles = prefill ? [...prefill.asHandles, ...readable.asHandles] : readable.asHandles;
        if (prefill?.freshUntil) {
            freshUntil = Math.max(freshUntil, prefill.freshUntil);
        }
        if (prefill) {
            await this.saved.markUsed(prefill.entryId);
            savedNote = {
                ...(savedNote ?? { remembered: false }),
                label: savedNote?.label ?? prefill.label,
                reused: false,
                fromSaved: prefill.covered,
                ...(prefill.service ? { service: prefill.service, askedService: prefill.askedService } : {}),
            };
        }
        return {
            outcome: "answered",
            askId,
            ...(Object.keys(answerValues).length > 0 ? { values: answerValues } : {}),
            ...(Object.keys(answerHandles).length > 0 ? { handles: answerHandles } : {}),
            ...(answerAsHandles.length > 0 ? { asHandles: answerAsHandles } : {}),
            ...(freshUntil ? { freshUntil } : {}),
            ...(savedNote ? { saved: { ...savedNote, ...(savedNote.remembered ? this.syncedFlag() : {}) } } : {}),
            ...(userNote ? { userNote } : {}),
            answeredAt,
            ...(late ? { late: true } : {}),
        };
    }
    async deliverLateAnswer(record, answered) {
        const { conversationId, threadId } = record.ask;
        const runner = this.options.getRunner();
        if (!runner || !conversationId) {
            return {
                ok: false,
                error: "That answer was recorded, but the agent thread it belongs to is no longer reachable.",
            };
        }
        const detail = record.ask.detail;
        const title = userAskTitleOf(detail);
        const body = {
            outcome: "answered",
            late: true,
            askId: record.ask.askId,
            ...(answered.responses
                ? { answers: userAskReadableAnswers(userAskQuestionsOf(detail), answered.responses) }
                : {}),
            ...(answered.values ? { values: answered.values } : {}),
            ...(answered.handles ? { handles: answered.handles } : {}),
            ...(answered.userNote ? { userNote: answered.userNote } : {}),
        };
        const message = [
            `${PI_LATE_ANSWER_PREFIX} A late answer arrived for the ask you already continued past: "${title}".`,
            "Adapt if it changes what you were doing, and say so plainly if it is too late to change.",
            JSON.stringify(body),
        ].join("\n");
        try {
            await runner.sendAgentInput({
                conversationId,
                threadId,
                message,
                metadata: { userAsk: { askId: record.ask.askId, late: true } },
            });
            return { ok: true };
        }
        catch (error) {
            return {
                ok: false,
                error: error?.message ||
                    "That answer was recorded, but it could not be delivered to the agent.",
            };
        }
    }
    async getSecureValueFingerprints() {
        const key = await this.saved.valuesKey();
        if (this.fingerprintCache?.key === key) {
            return this.fingerprintCache.fingerprints;
        }
        const fingerprints = mergeFingerprints(fingerprintSecrets(await this.saved.readAllValues(), fingerprintParams), this.retainedFingerprints);
        this.fingerprintCache = { key, fingerprints };
        return fingerprints;
    }
    existingRecordFor(matches, account) {
        const same = matches.find((entry) => sameAccount(usableAccount(entry.service, entry.account), account));
        if (same) {
            return same.id;
        }
        if (matches.length === 1 && (!account || !usableAccount(matches[0].service, matches[0].account))) {
            return matches[0].id;
        }
        return "";
    }
    async missingHandleMessage(handle, reason) {
        if (reason === "other_task") {
            return "That handle belongs to another task: a value the user gave without saving it is usable only by the task that asked for it. Call request_secure_input yourself (with the same service and account, saved values come back without asking the user).";
        }
        if (reason === "expired" || (await this.saved.issued(handle))) {
            return "That handle has expired: a value the user gave without saving it stays usable for 30 minutes after they gave it. Ask for it again with request_secure_input (a one-time code may need a fresh one sent first).";
        }
        return "Stella never issued that handle, so it was probably copied wrong. Pass the exact handle for this field from the `handles` of your request_secure_input result (handles.<field id>); calling request_secure_input again with the same service returns remembered values without asking the user.";
    }
    async resolveHandle(handle, request) {
        return await this.saved.resolve(handle, ownerOfRequest(request));
    }
    async revealSecureValueForFill(request) {
        const handle = typeof request?.handle === "string" ? request.handle : "";
        if (!isUserAskSecretHandle(handle)) {
            return { ok: false, error: "That is not a secure value handle." };
        }
        const resolved = await this.resolveHandle(handle, request);
        if (this.fromAnotherAccount(request)) {
            return { ok: false, error: OTHER_ACCOUNT_MESSAGE };
        }
        if (!resolved.ok) {
            return { ok: false, error: await this.missingHandleMessage(handle, resolved.reason) };
        }
        return {
            ok: true,
            value: resolved.value,
            label: resolved.label,
            ...(resolved.expiresAt ? { expiresAt: resolved.expiresAt } : {}),
        };
    }
    askNotificationsEnabled() {
        const dir = this.options.getStellaAppDir();
        return dir ? getUserAskNotifications(dir) : true;
    }
    storeAskNotifications(enabled) {
        const dir = this.options.getStellaAppDir();
        if (dir) {
            setUserAskNotifications(dir, enabled);
        }
    }
    getAskNotifications() {
        return { enabled: this.askNotificationsEnabled() };
    }
    async setAskNotifications(enabled) {
        this.storeAskNotifications(enabled);
        await this.cloudRequest(CLOUD_NOTIFICATIONS_PATH, {
            method: "PUT",
            body: JSON.stringify({ enabled }),
        });
        return { enabled };
    }
    getSavedValuesSync() {
        return this.sync.getStatus();
    }
    async setSavedValuesSync(payload) {
        return await this.sync.setEnabled(payload?.enabled !== false);
    }
    async savedValuesSyncAction(payload) {
        switch (payload?.action) {
            case "answer":
                return typeof payload.joinId === "string"
                    ? await this.sync.answerJoin(payload.joinId)
                    : { ok: false, error: "No request named." };
            case "allow":
            case "decline":
                return typeof payload.joinId === "string"
                    ? await this.sync.decideJoin(payload.joinId, payload.action === "allow")
                    : { ok: false, error: "No request named." };
            case "confirm":
                this.sync.confirmJoin();
                return { ok: true };
            case "askAgain":
                return await this.sync.askAgain();
            case "skip":
                return await this.sync.skipJoin();
            case "startOver":
                return await this.sync.startOver();
            case "remove":
                return typeof payload.deviceId === "string"
                    ? await this.sync.removeListedDevice(payload.deviceId)
                    : { ok: false, error: "No device named." };
            default:
                return { ok: false, error: "Unknown action." };
        }
    }
    async listStoredSecureValues() {
        return await this.saved.list();
    }
    async deleteStoredSecureValues(payload) {
        const deleted = await this.saved.remove(payload ?? {});
        this.fingerprintCache = null;
        return { ok: true, deleted };
    }
    async renameStoredSecureValue(payload) {
        const ok = await this.saved.rename(typeof payload?.id === "string" ? payload.id : "", typeof payload?.label === "string" ? payload.label : "");
        return ok ? { ok: true } : { ok: false, error: "That saved value could not be renamed." };
    }
    async takeSecureValue(handle) {
        if (!isUserAskSecretHandle(handle)) {
            return null;
        }
        return await this.saved.take(handle);
    }
    async useSecureValue(request) {
        const handle = typeof request?.handle === "string" ? request.handle : "";
        const target = request?.target;
        const usedAt = serverNow();
        if (!isUserAskSecretHandle(handle)) {
            return {
                handle,
                target: target?.kind ?? "command",
                usedAt,
                detail: "That is not a secure value handle.",
                ok: false,
            };
        }
        const resolved = await this.resolveHandle(handle, request);
        if (this.fromAnotherAccount(request)) {
            return { handle, target: target?.kind ?? "command", usedAt, detail: OTHER_ACCOUNT_MESSAGE, ok: false };
        }
        if (!resolved.ok) {
            return {
                handle,
                target: target?.kind ?? "command",
                usedAt,
                detail: await this.missingHandleMessage(handle, resolved.reason),
                ok: false,
            };
        }
        const value = resolved.value;
        if (target?.kind === "browser_field") {
            const result = await this.typeIntoBrowserField(target, value, resolved);
            return { handle, target: "browser_field", usedAt, ...result };
        }
        if (target?.kind === "command") {
            const prepared = resolveSecretCommand(target.command, target.placeholder);
            if (!prepared.ok) {
                return {
                    handle,
                    target: "command",
                    usedAt,
                    detail: prepared.error,
                    ok: false,
                };
            }
            const result = await runSecretCommand({
                resolved: prepared.command,
                cwd: target.cwd,
                secret: value,
            });
            const output = scrubSecret(result.output, value, await this.getSecureValueFingerprints()).trim();
            const status = result.timedOut
                ? "timed out"
                : result.status === null
                    ? "failed to start"
                    : `exit ${result.status}`;
            return {
                handle,
                target: "command",
                usedAt,
                detail: `${status}${output ? `\n${output}` : ""}`.slice(0, RECEIPT_DETAIL_LIMIT),
                ok: result.ok,
            };
        }
        if (target?.kind === "keychain") {
            const result = await this.storeInKeychain(target, value);
            return { handle, target: "keychain", usedAt, ...result };
        }
        return {
            handle,
            target: "command",
            usedAt,
            detail: "That is not a place a secure value can go.",
            ok: false,
        };
    }
    async typeIntoBrowserField(target, value, resolved) {
        const browser = this.options.getInAppBrowserService();
        if (!browser) {
            return { detail: "Stella's browser is not open on this computer.", ok: false };
        }
        const tabId = typeof target.tabId === "string" && target.tabId
            ? target.tabId
            : browser.listDebuggerTargets()[0]?.id;
        if (!tabId) {
            return { detail: "No browser tab is open to type into.", ok: false };
        }
        const mode = target.mode === "move" || target.mode === "clear" ? target.mode : "fill";
        const seed = randomInt(0, 2 ** 31);
        const hash = secureFillHash(value, seed);
        const inspect = async (clear) => {
            try {
                const evaluated = await browser.sendDebuggerCommand(tabId, "Runtime.evaluate", {
                    expression: secureFieldScript({
                        hash,
                        seed,
                        length: value.length,
                        ...(mode === "clear" ? {} : { selector: target.selector }),
                        ...(clear ? { clear } : {}),
                    }),
                    returnByValue: true,
                });
                const report = evaluated?.result?.value;
                return report && Array.isArray(report.landed) ? report : null;
            }
            catch {
                return null;
            }
        };
        const finish = (outcome) => {
            const written = secureFillReceipt({
                label: resolved?.label ?? "",
                selector: target.selector,
                mode,
                outcome,
            });
            return {
                detail: scrubSecret(written.detail, value).slice(0, RECEIPT_DETAIL_LIMIT),
                ok: written.ok,
            };
        };
        const cleared = mode === "fill" ? 0 : ((await inspect("all"))?.cleared ?? 0);
        if (mode === "clear") {
            return finish({ tabId, cleared });
        }
        try {
            await browser.sendDebuggerCommand(tabId, "DOM.enable", {});
            const document = await browser.sendDebuggerCommand(tabId, "DOM.getDocument", { depth: 0 });
            const rootNodeId = document?.root?.nodeId;
            if (!rootNodeId) {
                return { detail: "That tab has no document to type into.", ok: false };
            }
            const found = await browser.sendDebuggerCommand(tabId, "DOM.querySelector", { nodeId: rootNodeId, selector: target.selector });
            if (!found?.nodeId) {
                return { detail: `No element matched ${target.selector}.`, ok: false };
            }
            await browser.sendDebuggerCommand(tabId, "DOM.focus", { nodeId: found.nodeId });
            await browser.sendDebuggerCommand(tabId, "Input.insertText", { text: value });
        }
        catch (error) {
            await inspect("all");
            return {
                detail: scrubSecret(error?.message || "The browser field could not be filled.", value).slice(0, RECEIPT_DETAIL_LIMIT),
                ok: false,
            };
        }
        const report = await inspect("visible-not-target");
        return finish({
            tabId,
            cleared,
            ...(report && report.cleared > 0 ? { clearedWrong: report.cleared } : {}),
            report,
        });
    }
    async storeInKeychain(target, value) {
        if (process.platform === "darwin") {
            const result = await storeInMacosKeychain({
                service: target.service,
                account: target.account,
                value,
            });
            if (result.ok) {
                return {
                    detail: `Stored in the macOS keychain under ${target.service} / ${target.account}.`,
                    ok: true,
                };
            }
            return {
                detail: scrubSecret(result.failure || "The keychain refused the item.", value).slice(0, RECEIPT_DETAIL_LIMIT),
                ok: false,
            };
        }
        const stellaAppDir = this.options.getStellaAppDir();
        if (!stellaAppDir) {
            return { detail: "This computer has no protected store to use.", ok: false };
        }
        try {
            storeKeychainFallback(stellaAppDir, target, value);
            return {
                detail: `Stored in Stella's OS-protected store under ${target.service} / ${target.account}.`,
                ok: true,
            };
        }
        catch (error) {
            return {
                detail: scrubSecret(error?.message || "The protected store refused the item.", value).slice(0, RECEIPT_DETAIL_LIMIT),
                ok: false,
            };
        }
    }
    async tellCloudUserAway(askId) {
        const path = `${CLOUD_ASKS_PATH}/${encodeURIComponent(askId)}/escalate`;
        const account = this.asks.get(askId)?.account;
        const response = await this.cloudRequest(path, {
            method: "POST",
            account,
            body: JSON.stringify({ away: true }),
        });
        if (response?.status === 400) {
            await this.cloudRequest(path, { method: "POST", account, body: JSON.stringify({ level: 3 }) });
        }
    }
    async cloudRequest(pathname, init) {
        const backendUrl = this.options.getBackendUrl?.();
        if (!backendUrl) {
            return null;
        }
        try {
            const token = await this.options.getAuthToken?.();
            if (!token) {
                return null;
            }
            const { deviceId: requestedDeviceId, account, ...requestInit } = init ?? {};
            if (account && accountOf(token) && accountOf(token) !== account) {
                return null;
            }
            const deviceId = requestedDeviceId || this.options.getDeviceId() || "";
            return await fetch(`${backendUrl.replace(/\/$/, "")}${pathname}`, {
                ...requestInit,
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                    ...(deviceId ? { "x-stella-device-id": deviceId } : {}),
                },
                signal: AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT_MS),
            });
        }
        catch {
            return null;
        }
    }
    async publishAsk(ask) {
        if (!ask.conversationId || !ask.originDeviceId) {
            return;
        }
        this.queueCloudPublish(ask.askId, { op: "open", ask });
    }
    async publishAskResolved(askId, state, reason) {
        this.queueCloudPublish(askId, { op: "close", state, ...(reason ? { reason } : {}) });
    }
    closeOrphanedOwnAsk(askId) {
        if (this.loadCloudOutbox().has(askId)) {
            return;
        }
        this.queueCloudPublish(askId, { op: "close", state: "canceled", reason: "origin_restarted" });
    }
    cloudOutboxPath() {
        const dir = this.options.getStellaAppDir();
        return dir ? path.join(dir, CLOUD_OUTBOX_FILE) : null;
    }
    loadCloudOutbox() {
        if (this.cloudOutbox) {
            return this.cloudOutbox;
        }
        this.cloudOutbox = new Map();
        const filePath = this.cloudOutboxPath();
        let loadedRawCount = 0;
        const cutoff = Date.now() - CLOUD_OUTBOX_MAX_AGE_MS;
        try {
            const parsed = filePath ? /** @type {any} */ (readPrivateJsonValueSync(filePath)) : null;
            for (const [askId, entry] of Object.entries(parsed?.entries ?? {})) {
                loadedRawCount += 1;
                if (entry?.op === "close" && !entry.ask && entry.queuedAt > cutoff) {
                    this.cloudOutbox.set(askId, entry);
                }
            }
        }
        catch { }
        if (loadedRawCount > this.cloudOutbox.size) {
            this.saveCloudOutbox();
        }
        if (this.cloudOutbox.size > 0) {
            if (this.authState === "signed_in") {
                this.scheduleCloudOutboxFlush(0);
            }
            else if (this.authState === "signed_out") {
                this.scheduleSignedOutOutboxExpiry();
            }
        }
        return this.cloudOutbox;
    }
    clearOutboxExpiryTimer() {
        if (this.cloudOutboxExpiryTimer) {
            clearTimeout(this.cloudOutboxExpiryTimer);
            this.cloudOutboxExpiryTimer = null;
        }
    }
    pruneExpiredOutbox() {
        const outbox = this.loadCloudOutbox();
        const cutoff = Date.now() - CLOUD_OUTBOX_MAX_AGE_MS;
        let pruned = false;
        for (const [askId, entry] of [...outbox]) {
            if (!(entry.queuedAt > cutoff)) {
                outbox.delete(askId);
                pruned = true;
            }
        }
        if (pruned) {
            this.saveCloudOutbox();
        }
        return pruned;
    }
    scheduleSignedOutOutboxExpiry() {
        this.clearOutboxExpiryTimer();
        if (this.authState !== "signed_out") {
            return;
        }
        const outbox = this.loadCloudOutbox();
        if (outbox.size === 0) {
            return;
        }
        let earliest = Number.POSITIVE_INFINITY;
        for (const entry of outbox.values()) {
            const queuedAt = Number(entry?.queuedAt);
            if (Number.isFinite(queuedAt) && queuedAt < earliest) {
                earliest = queuedAt;
            }
        }
        const delayMs = Number.isFinite(earliest)
            ? Math.max(0, earliest + CLOUD_OUTBOX_MAX_AGE_MS - Date.now() + 50)
            : 0;
        const timer = setTimeout(() => {
            this.cloudOutboxExpiryTimer = null;
            this.pruneExpiredOutbox();
            this.scheduleSignedOutOutboxExpiry();
        }, delayMs);
        timer.unref?.();
        this.cloudOutboxExpiryTimer = timer;
    }
    scheduleSaveCloudOutbox() {
        if (this.cloudOutboxSaveScheduled) {
            return;
        }
        this.cloudOutboxSaveScheduled = true;
        queueMicrotask(() => {
            if (!this.cloudOutboxSaveScheduled) {
                return;
            }
            this.cloudOutboxSaveScheduled = false;
            this.saveCloudOutbox();
        });
    }
    saveCloudOutbox() {
        this.cloudOutboxSaveScheduled = false;
        const filePath = this.cloudOutboxPath();
        if (!filePath) {
            return;
        }
        try {
            if (!this.cloudOutbox || this.cloudOutbox.size === 0) {
                fs.rmSync(filePath, { force: true });
                return;
            }
            const tmpPath = `${filePath}.${process.pid}.tmp`;
            writePrivateFileSync(tmpPath, JSON.stringify({ entries: Object.fromEntries(this.cloudOutbox) }));
            fs.renameSync(tmpPath, filePath);
        }
        catch (error) {
            console.warn("[user-asks] Failed to save the cloud outbox:", error.message);
        }
    }
    queueCloudPublish(askId, entry) {
        if (!this.options.getBackendUrl?.()) {
            return;
        }
        this.pruneExpiredOutbox();
        const outbox = this.loadCloudOutbox();
        if (entry.op === "close" && outbox.get(askId)?.op === "open") {
            entry = { ...entry, ask: outbox.get(askId).ask };
        }
        outbox.set(askId, { ...entry, account: outbox.get(askId)?.account ?? this.asks.get(askId)?.account ?? this.account, queuedAt: Date.now() });
        if (entry.op === "close") {
            this.saveCloudOutbox();
        }
        else {
            this.scheduleSaveCloudOutbox();
        }
        if (this.authState === "signed_out") {
            this.scheduleSignedOutOutboxExpiry();
        }
        else {
            this.scheduleCloudOutboxFlush(0);
        }
    }
    scheduleCloudOutboxFlush(delayMs) {
        if (this.authState === "signed_out") {
            this.scheduleSignedOutOutboxExpiry();
            return;
        }
        if (this.cloudOutboxTimer) {
            if (delayMs > 0) {
                return;
            }
            clearTimeout(this.cloudOutboxTimer);
        }
        this.cloudOutboxTimer = setTimeout(() => {
            this.cloudOutboxTimer = null;
            void this.flushCloudOutbox();
        }, delayMs);
        this.cloudOutboxTimer.unref?.();
    }
    async flushCloudOutbox() {
        if (this.cloudOutboxFlushing) {
            await this.cloudOutboxFlushing;
            if (this.loadCloudOutbox().size > 0 && this.authState !== "signed_out") {
                this.scheduleCloudOutboxFlush(0);
            }
            return;
        }
        let confirmedSignedOut = false;
        this.cloudOutboxFlushing = (async () => {
            this.pruneExpiredOutbox();
            const outbox = this.loadCloudOutbox();
            if (outbox.size === 0) {
                this.clearOutboxExpiryTimer();
                return;
            }
            const backendUrl = this.options.getBackendUrl?.();
            if (!backendUrl) {
                this.authState = "signed_out";
                confirmedSignedOut = true;
                this.scheduleSignedOutOutboxExpiry();
                return;
            }
            let token = null;
            try {
                token = (await this.options.getAuthToken?.()) ?? null;
            }
            catch {
                return;
            }
            if (!token) {
                this.authState = "signed_out";
                confirmedSignedOut = true;
                this.scheduleSignedOutOutboxExpiry();
                return;
            }
            this.authState = "signed_in";
            this.clearOutboxExpiryTimer();
            for (const [askId, entry] of [...outbox]) {
                if (outbox.get(askId) !== entry) {
                    continue;
                }
                const stale = !(entry.queuedAt > Date.now() - CLOUD_OUTBOX_MAX_AGE_MS);
                const delivered = stale || (await this.sendCloudPublish(askId, entry));
                if (delivered && outbox.get(askId) === entry) {
                    outbox.delete(askId);
                    this.saveCloudOutbox();
                }
            }
        })().finally(() => {
            this.cloudOutboxFlushing = null;
        });
        await this.cloudOutboxFlushing;
        if (!confirmedSignedOut && this.loadCloudOutbox().size > 0 && this.authState !== "signed_out") {
            this.scheduleCloudOutboxFlush(CLOUD_OUTBOX_RETRY_MS);
        }
    }
    async sendCloudPublish(askId, entry) {
        if (entry.op === "open" || entry.ask) {
            const opened = await this.sendAskOpen(entry.ask, entry.account);
            if (!opened) {
                return false;
            }
            if (entry.op === "open") {
                return true;
            }
        }
        const response = await this.cloudRequest(`${CLOUD_ASKS_PATH}/${encodeURIComponent(askId)}/cancel`, {
            method: "POST",
            account: entry.account,
            body: JSON.stringify({ state: entry.state, ...(entry.reason ? { reason: entry.reason } : {}) }),
        });
        return cloudPublishSettled(response);
    }
    async sendAskOpen(ask, account) {
        // A computer-bound card is published as "present": the cloud never pushes it, and this computer never
        // reports the user away for it (userLeft). An older cloud refuses its detail field: send it without.
        const bound = userAskComputerBound(ask.detail);
        const present = bound || this.asks.get(ask.askId)?.present === true;
        if (bound) {
            this.options.log?.("user_ask_push", { askId: ask.askId, reason: "open", outcome: "computer_bound" });
        }
        let response = await this.postAskOpen(ask, present, account);
        if ((bound || userAskCardOf(ask.detail)) && response?.status === 400) {
            response = await this.postAskOpen({ ...ask, detail: userAskDetailForOlderBackend(ask.detail) }, present, account);
        }
        if (present && !bound && response?.status === 400) {
            return cloudPublishSettled(await this.postAskOpen(ask, false, account));
        }
        return cloudPublishSettled(response);
    }
    async postAskOpen(ask, present, account) {
        return await this.cloudRequest(CLOUD_ASKS_PATH, {
            method: "POST",
            account,
            body: JSON.stringify({
                askId: ask.askId,
                kind: ask.kind,
                conversationId: ask.conversationId,
                threadId: ask.threadId || "orchestrator",
                toolCallId: ask.toolCallId || ask.askId,
                ...(ask.agentLabel ? { agentLabel: ask.agentLabel } : {}),
                originDeviceId: ask.originDeviceId,
                urgency: USER_ASK_LEGACY_LEVEL[ask.tier],
                blocking: ask.blocking,
                ...(ask.deadlineAt === undefined
                    ? {}
                    : { timeoutMs: Math.max(0, ask.deadlineAt - ask.createdAt) }),
                ...(present ? { present: true } : {}),
                detail: ask.detail,
                ...(ask.recipientKey ? { recipientKey: ask.recipientKey } : {}),
            }),
        });
    }
    ensureBackendClient() {
        const baseUrl = this.options.getBackendUrl?.();
        if (!baseUrl) {
            return null;
        }
        if (this.backend?.baseUrl === baseUrl) {
            return this.backend.lease.client;
        }
        this.remoteWatchStop?.();
        this.remoteWatchStop = null;
        this.remoteLive = false;
        this.backend?.lease.release();
        this.backend = {
            baseUrl,
            lease: leaseBackendClient({
                baseUrl,
                getToken: async (request) => (await this.options.getAuthToken?.(request)) ?? null,
            }),
        };
        return this.backend.lease.client;
    }
    armRemotePollTimer() {
        if (this.remoteLive || this.remotePollTimer || this.authState === "signed_out") {
            return;
        }
        if (!this.options.getBackendUrl?.()) {
            return;
        }
        const timer = setInterval(() => {
            if (this.remoteLive || this.authState === "signed_out") {
                clearInterval(timer);
                if (this.remotePollTimer === timer) {
                    this.remotePollTimer = null;
                }
                return;
            }
            this.startRemoteAnswerSync();
            this.claimRemoteAnswers();
            if (this.mirrorStarted) {
                void this.refreshMirror();
            }
        }, REMOTE_ANSWER_POLL_MS);
        timer.unref?.();
        this.remotePollTimer = timer;
    }
    clearRemotePollTimer() {
        if (this.remotePollTimer) {
            clearInterval(this.remotePollTimer);
            this.remotePollTimer = null;
        }
    }
    startRemoteAnswerSync() {
        if (this.authState === "signed_out") {
            this.clearRemotePollTimer();
            return;
        }
        const client = this.ensureBackendClient();
        if (!client) {
            this.clearRemotePollTimer();
            return;
        }
        if (!this.remoteWatchStop) {
            this.remoteWatchStop = client.watch(CLOUD_OPEN_ASKS_VIEW, {}, (rows) => {
                this.remoteLive = true;
                this.clearRemotePollTimer();
                this.applyMirror(rows);
                this.claimRemoteAnswers();
            }, () => {
                this.remoteWatchStop?.();
                this.remoteWatchStop = null;
                this.remoteLive = false;
                if (this.authState !== "signed_out" && (this.mirrorStarted || this.asks.size > 0)) {
                    this.armRemotePollTimer();
                }
            });
        }
        if (!this.remoteLive) {
            this.armRemotePollTimer();
        }
    }
    stopRemoteAnswerSync() {
        this.remoteWatchStop?.();
        this.remoteWatchStop = null;
        this.clearRemotePollTimer();
        this.remoteLive = false;
        this.backend?.lease.release();
        this.backend = null;
        if (this.cloudOutboxSaveScheduled) {
            this.saveCloudOutbox();
        }
    }
    claimRemoteAnswers() {
        for (const record of this.asks.values()) {
            if (userAskIsOpen(record.ask.state)) {
                void this.claimRemoteAnswer(record.ask.askId);
            }
        }
    }
    async claimRemoteAnswer(askId) {
        if (this.claiming.has(askId)) {
            return;
        }
        const originDeviceId = this.asks.get(askId)?.ask.originDeviceId ||
            this.options.getDeviceId() ||
            "";
        if (!originDeviceId) {
            return;
        }
        this.claiming.add(askId);
        try {
            const response = await this.cloudRequest(`${CLOUD_ASKS_PATH}/${encodeURIComponent(askId)}/answer?deviceId=${encodeURIComponent(originDeviceId)}`, { method: "GET", deviceId: originDeviceId });
            if (!response || !response.ok) {
                return;
            }
            const body = await response.json().catch(() => null);
            const answer = body?.answer;
            if (!answer || typeof answer !== "object") {
                if (body?.state === "canceled") {
                    this.cancel({ askId, reason: body.reason });
                }
                else if (body?.state === "expired") {
                    this.expire(askId);
                }
                return;
            }
            if (answer.answeredOnDeviceId &&
                answer.answeredOnDeviceId === (this.options.getDeviceId() ?? "")) {
                return;
            }
            await this.answer({ ...answer, askId });
        }
        catch {
            return;
        }
        finally {
            this.claiming.delete(askId);
        }
    }
    updateAsk(askId, patch) {
        const record = this.asks.get(askId);
        if (!record) {
            return null;
        }
        const ask = /** @type {import("@stella/contracts/user-ask").UserAsk} */ ({
            ...record.ask,
            ...patch,
            revision: record.ask.revision + 1,
            updatedAt: serverNow(),
        });
        record.ask = ask;
        userAskUpdated.broadcast(this.options.getAllWindows(), ask);
        return ask;
    }
    closeRecord(askId, state, reason) {
        const record = this.asks.get(askId);
        if (!record) {
            return;
        }
        this.stopWatchingPresence(record);
        if (record.timeoutTimer) {
            clearTimeout(record.timeoutTimer);
        }
        if (record.ttlTimer) {
            clearTimeout(record.ttlTimer);
        }
        record.ask = { ...record.ask, state, updatedAt: serverNow() };
        this.asks.delete(askId);
        userAskClosed.broadcast(this.options.getAllWindows(), { askId, state });
        void this.publishAskResolved(askId, state, reason);
        if (this.asks.size === 0 && !this.mirrorStarted) {
            this.stopRemoteAnswerSync();
        }
    }
}
