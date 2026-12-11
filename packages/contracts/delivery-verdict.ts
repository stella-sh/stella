import { OWNER_GENERATION_STALE } from "./backend/protocol.js";
import { conversationGoneStatus, isConversationGone } from "./conversation-gone.js";

/**
 * What a queue that sends saved work to the cloud does after one send failed:
 * - `retry`: a passing failure (offline, busy, a server error): back off and send it again.
 * - `signin`: the cloud asks for a sign-in: the work is kept and waits for one.
 * - `hold`: the work is another account's: it waits, unsent, until that account is signed in here again.
 * - `gone`: the conversation isn't there for the signed-in account (404/410): asking again gets the same answer.
 * - `stale`: the work's owner generation was retired (the account's data was reset): it is given up on.
 * - `refused`: the cloud refuses it for good (forbidden or malformed): it is given up on.
 */
export type DeliveryVerdict = "retry" | "signin" | "hold" | "gone" | "stale" | "refused";

/** The account a queued row was written under and the account signed in now (null while it can't be read). */
export type DeliveryAccounts = { row: string | null; current: string | null };

/**
 * A queued row of another account (by owner generation) waits for that account: the cloud would only answer it as not
 * found for this one. Rows written before generations were recorded (none) go under any account.
 */
export const otherAccountsRow = (accounts: DeliveryAccounts): boolean =>
  accounts.current !== null && Boolean(accounts.row) && accounts.row !== accounts.current;

/** A not-found answer is final only while the signed-in account can be read and the row is that account's own. */
export const notFoundIsFinal = (accounts: DeliveryAccounts): boolean =>
  accounts.current !== null && !otherAccountsRow(accounts);

/**
 * Sorts one failed send. `error` is a backend error (`code`, `retryable`, `reason`), a `ConversationGoneError`, or an
 * HTTP answer as `{ status, code }`. With `accounts`, a not-found is final only while the signed-in account can be read
 * (otherwise it is tried again later) and only for that account's own row (another account's row is held).
 */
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