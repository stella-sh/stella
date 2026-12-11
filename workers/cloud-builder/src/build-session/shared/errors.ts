export class AgentTurnError extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "AgentTurnError";
  }
}

export class AgentTurnAuthorityLostError extends Error {
  constructor() {
    super("Cloud agent attempt authority was lost.");
    this.name = "AgentTurnAuthorityLostError";
  }
}

export class OwnerPurgeFenceError extends Error {
  constructor() {
    super("This owner's cloud activity is being purged.");
    this.name = "OwnerPurgeFenceError";
  }
}

export class OwnerFenceUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("The owner fence could not be reached.", cause === undefined ? undefined : { cause });
    this.name = "OwnerFenceUnavailableError";
  }
}

export const ownerFenceRefusalError = (refusal: { status: number; code?: string }): Error =>
  refusal.status >= 500 || refusal.code === "lease_capacity"
    ? new OwnerFenceUnavailableError()
    : new OwnerPurgeFenceError();

export class TurnStateOwnerCallError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(`Turn state owner operation failed (${status}).`);
    this.name = "TurnStateOwnerCallError";
  }
}

const TURN_STATE_AUTHORITY_ERROR_CODES = new Set([
  "archive_not_durable",
  "operation_scope_mismatch",
  "owner_fence_changed",
  "owner_scope_mismatch",
  "turn_state_abort_conflict",
]);

export const isTurnStateAuthorityError = (error: unknown): boolean =>
  error instanceof TurnStateOwnerCallError &&
  error.code !== undefined &&
  TURN_STATE_AUTHORITY_ERROR_CODES.has(error.code);

export class TurnStateRegistryBookkeepingError extends Error {
  constructor(
    readonly historyCursor: string,
    readonly manifestId: string | undefined,
    cause: unknown,
  ) {
    super(
      "Turn state registry bookkeeping failed after the world checkpoint.",
      {
        cause,
      },
    );
    this.name = "TurnStateRegistryBookkeepingError";
  }
}
