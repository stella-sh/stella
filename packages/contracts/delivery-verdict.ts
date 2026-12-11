import { OWNER_GENERATION_STALE } from "./backend/protocol.js";
import { conversationGoneStatus, isConversationGone } from "./conversation-gone.js";

export type DeliveryVerdict = "retry" | "signin" | "hold" | "gone" | "stale" | "refused";

export type DeliveryAccounts = { row: string | null; current: string | null };

export const otherAccountsRow = (accounts: DeliveryAccounts): boolean =>
  accounts.current !== null && Boolean(accounts.row) && accounts.row !== accounts.current;

export const notFoundIsFinal = (accounts: DeliveryAccounts): boolean =>
  accounts.current !== null && !otherAccountsRow(accounts);

export const deliveryVerdict = (error: unknown, accounts?: DeliveryAccounts): DeliveryVerdict => {
  const failure =
    error && typeof error === "object"
      ? (error as { status?: unknown; code?: unknown; reason?: unknown; retryable?: unknown; message?: unknown })
      : null;
  if (
    failure?.reason === OWNER_GENERATION_STALE ||
    failure?.code === OWNER_GENERATION_STALE ||
    failure?.code === "OWNER_DATA_GENERATION_STALE" ||
    (typeof failure?.message === "string" && failure.message.includes("OWNER_DATA_GENERATION_STALE"))
  ) {
    return "stale";
  }
  const status = typeof failure?.status === "number" ? failure.status : 0;
  if (isConversationGone(error) || conversationGoneStatus(status) !== null || failure?.code === "NOT_FOUND") {
    if (!accounts || notFoundIsFinal(accounts)) return "gone";
    return accounts.current === null ? "retry" : "hold";
  }
  if (status === 401 || failure?.code === "UNAUTHENTICATED") return "signin";
  if (failure?.retryable !== true && (failure?.code === "FORBIDDEN" || failure?.code === "BAD_REQUEST")) {
    return "refused";
  }
  return "retry";
};