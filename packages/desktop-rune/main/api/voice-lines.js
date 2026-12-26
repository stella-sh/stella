/** @typedef {import("@stella/contracts/desktop/desktop-types").VoiceTranscriptPayload} VoiceTranscriptPayload */
/** @typedef {VoiceTranscriptPayload & { eventId: string; timestamp: number }} SpokenLine */
const RETRY_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const LOOK_AGAIN_MS = 5_000;
const SESSIONS_KEPT = 50;
/**
 * What is said in a call, on its way to the chat. A line belongs to the account its voice session began under and is
 * written only while that one is signed in, in its chat's order, and once: its id stays the same. Until then it waits
 * here, in memory.
 * @param {{
 *   getAccount: () => string | null;
 *   getRunner: () => { persistVoiceTranscript(line: unknown): Promise<unknown> } | null;
 *   chatOf: (conversationId: unknown) => string;
 * }} options `chatOf` throws for another chat than the one on the screen.
 */
export const createSpokenLines = ({ getAccount, getRunner, chatOf }) => {
    /**
     * By voice session: a new one may begin before the last one is done. The chat is the last one it was in while its
     * account was signed in.
     * @type {Map<string, { account: string | null; conversationId?: string }>}
     */
    const sessions = new Map();
    /** @type {Array<SpokenLine & { account: string | null }>} */
    let lines = [];
    let writing = false;
    let failures = 0;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const write = async () => {
        if (writing) return;
        writing = true;
        clearTimeout(timer);
        /** Chats that didn't take a line in this round. Their next ones wait behind it. */
        const refused = new Set();
        try {
            for (;;) {
                const now = getAccount();
                // A chat kept only on this computer keeps nothing beyond a change of account.
                lines = lines.filter((line) => line.account === now || !line.conversationId.startsWith("local_"));
                const line = lines.find((entry) => entry.account === now && !refused.has(entry.conversationId));
                const runner = getRunner();
                if (!line || !runner) break;
                try {
                    await runner.persistVoiceTranscript(line);
                    lines = lines.filter((entry) => entry !== line);
                }
                catch (error) {
                    // The runtime may be starting for longer than expected, so it stays.
                    refused.add(line.conversationId);
                    // Only the kind of error: a message might repeat what was said.
                    if (failures === 0) console.warn("[voice] a spoken line waits:", error instanceof Error ? error.name : "unknown error");
                }
            }
        }
        finally {
            writing = false;
            failures = refused.size > 0 ? failures + 1 : 0;
            if (lines.length > 0) {
                timer = setTimeout(() => void write(), failures > 0 ? Math.min(RETRY_MS * 2 ** Math.max(0, failures - 10), RETRY_MAX_MS) : LOOK_AGAIN_MS);
                timer.unref?.();
            }
        }
    };
    return {
        /** @param {unknown} sessionId @param {unknown} conversationId */
        begin: (sessionId, conversationId) => {
            if (typeof sessionId !== "string" || !sessionId) return;
            /** @type {{ account: string | null; conversationId?: string }} */
            const session = { account: getAccount() };
            try {
                session.conversationId = chatOf(conversationId);
            }
            catch {
                // Its first line says it.
            }
            sessions.set(sessionId, session);
            for (const old of sessions.keys()) {
                if (sessions.size <= SESSIONS_KEPT) break;
                sessions.delete(old);
            }
        },
        /** @param {SpokenLine} said */
        say: ({ sessionId, ...line }) => {
            const session = sessions.get(sessionId);
            if (!session) throw new Error("The line's voice session isn't known.");
            // Once another account is in, or nobody, the window may already show a chat of theirs.
            if (session.account === getAccount()) session.conversationId = chatOf(line.conversationId);
            if (!session.conversationId) throw new Error("The voice session's chat isn't known.");
            lines.push({ ...line, sessionId, conversationId: session.conversationId, account: session.account });
            void write();
        },
        write,
        clear: () => {
            lines = [];
            sessions.clear();
        },
    };
};
