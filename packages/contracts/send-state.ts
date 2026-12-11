export type NotSentReason =
  | "storage"
  | "network"
  | "rejected"
  | "attachment"
  | "turn_failed";

export type SendState =
  | { kind: "composing" }
  | { kind: "persisting"; offered?: true }
  | { kind: "queued"; cancelRequested: boolean; offered?: true }
  | { kind: "admitting"; cancelRequested: boolean; offered?: true }
  | { kind: "dispatched"; cancelRequested: boolean }
  | { kind: "settled" }
  | { kind: "not_sent"; reason: NotSentReason; message: string; offered?: true };

export type SendEvent =
  | { type: "persisted" }
  | { type: "claimed" }
  | { type: "released" }
  | { type: "offered" }
  | { type: "dispatched" }
  | { type: "cancel_requested" }
  | { type: "settled" }
  | { type: "failed"; reason: NotSentReason; message: string }
  | { type: "retry" };

export const offeredIn = (state: SendState): boolean =>
  state.kind === "dispatched" || ("offered" in state && state.offered === true);

export const stopPendingIn = (state: SendState): boolean =>
  "cancelRequested" in state && state.cancelRequested && offeredIn(state);

export const transitionSend = (state: SendState, event: SendEvent): SendState | null => {
  switch (event.type) {
    case "persisted":
      return state.kind === "composing" || state.kind === "persisting"
        ? { kind: "queued", cancelRequested: false, ...(offeredIn(state) ? { offered: true as const } : {}) }
        : null;
    case "claimed":
      return state.kind === "queued"
        ? { kind: "admitting", cancelRequested: state.cancelRequested, ...(state.offered ? { offered: true as const } : {}) }
        : null;
    case "released":
      return state.kind === "admitting"
        ? { kind: "queued", cancelRequested: state.cancelRequested, ...(state.offered ? { offered: true as const } : {}) }
        : null;
    case "offered":
      return state.kind === "admitting" ? { ...state, offered: true } : null;
    case "dispatched":
      return state.kind === "admitting" || state.kind === "queued"
        ? { kind: "dispatched", cancelRequested: state.cancelRequested }
        : null;
    case "cancel_requested":
      return state.kind === "queued" || state.kind === "admitting" || state.kind === "dispatched"
        ? { ...state, cancelRequested: true }
        : null;
    case "settled":
      return state.kind === "settled" || state.kind === "not_sent" ? null : { kind: "settled" };
    case "failed":
      if (event.reason !== "storage" && stopPendingIn(state)) return { kind: "queued", cancelRequested: true, offered: true };
      return { kind: "not_sent", reason: event.reason, message: event.message, ...(offeredIn(state) ? { offered: true as const } : {}) };
    case "retry":
      return state.kind === "not_sent" ? { kind: "persisting", ...(state.offered ? { offered: true as const } : {}) } : null;
  }
};

export const sendStateInFlight = (state: SendState): boolean =>
  state.kind === "persisting" ||
  state.kind === "queued" ||
  state.kind === "admitting" ||
  state.kind === "dispatched" ||
  state.kind === "settled";
