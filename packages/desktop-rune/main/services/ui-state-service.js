import { uiStateUpdated } from "../api/events.js";
export class UiStateService {
    state = /** @type {import("@stella/contracts/desktop/ui").UiState} */ ({
        mode: 'chat',
        conversationId: null,
        isVoiceRtcActive: false,
    });
    deps = null;
    voiceActiveListeners = new Set();
    bind(deps) {
        this.deps = deps;
    }
    /** Plain copy for a host swap's handover. */
    snapshot() {
        return { ...this.state };
    }
    /** Takes over the previous host generation's state: the window keeps its selection across a swap and only sends changes. */
    adopt(previous) {
        if (!previous || typeof previous !== 'object')
            return;
        if (previous.mode === 'chat' || previous.mode === 'voice')
            this.state.mode = previous.mode;
        if (typeof previous.conversationId === 'string' || previous.conversationId === null)
            this.state.conversationId = previous.conversationId;
        if (typeof previous.isVoiceRtcActive === 'boolean')
            this.state.isVoiceRtcActive = previous.isVoiceRtcActive;
    }
    update(partial) {
        Object.assign(this.state, partial);
        this.broadcast();
    }
    broadcast() {
        if (!this.deps)
            return;
        const targets = this.deps.broadcastTarget.getAllWindows();
        uiStateUpdated.broadcast(targets, this.state);
    }
    onVoiceActiveChanged(listener) {
        this.voiceActiveListeners.add(listener);
        return () => {
            this.voiceActiveListeners.delete(listener);
        };
    }
    notifyVoiceActive() {
        for (const listener of this.voiceActiveListeners) {
            try {
                listener(this.state.isVoiceRtcActive);
            }
            catch (error) {
                console.warn('[ui-state] voice listener threw:', error);
            }
        }
    }
    deactivateVoiceModes() {
        if (!this.state.isVoiceRtcActive) {
            return false;
        }
        this.state.isVoiceRtcActive = false;
        this.broadcast();
        this.notifyVoiceActive();
        return true;
    }
    activateVoiceRtc(conversationId) {
        const wasActive = this.state.isVoiceRtcActive;
        this.state.isVoiceRtcActive = true;
        this.state.mode = 'voice';
        this.state.conversationId = conversationId ?? this.state.conversationId;
        this.broadcast();
        if (!wasActive)
            this.notifyVoiceActive();
    }
}
