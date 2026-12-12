import {
  DISPATCH_BUSY_COMPUTER_GRACE_MS,
  PLACEMENT_PROTOCOL,
  type DispatchPayload,
  type DispatchSubmitRequest,
  type DispatchSummary,
  type ExecutionTargetMode,
} from "@stella/contracts/turn-plane/placement";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { PendingCloudTurnSubmission } from "./conversation-outbox";
import type { DesktopExecutionTarget } from "../execution-placement/execution-target-store";

export type BrowserExecutionDispatch = DispatchSummary;

const routingFields = (
  target?: DesktopExecutionTarget,
): { targetMode: ExecutionTargetMode; targetDeviceId?: string } => {
  const selected = target ?? { mode: "automatic" as const };
  return {
    targetMode: selected.mode,
    ...(selected.mode === "device"
      ? { targetDeviceId: selected.deviceId }
      : {}),
  };
};

const canonicalExecution = (
  execution: CloudExecutionSelection | null,
): CloudExecutionSelection | null =>
  execution
    ? ({
        engine: execution.engine,
        provider: execution.provider,
        model: execution.model,
        reasoningEffort: execution.reasoningEffort,
        ...(execution.fastMode ? { fastMode: true } : {}),
      } as CloudExecutionSelection)
    : null;

export const browserExecutionPayload = (args: {
  clientMsgId: string;
  conversationId: string;
  submission: PendingCloudTurnSubmission;
}): DispatchPayload => {
  if (args.submission.requestedConversationId !== args.conversationId) {
    throw new Error(
      "Reliable browser execution changed conversation authority.",
    );
  }
  const execution = canonicalExecution(args.submission.execution);
  return {
    schemaVersion: 1,
    prompt: args.submission.prompt,
    conversationId: args.conversationId,
    clientMsgId: args.clientMsgId,
    ...(args.submission.locale ? { locale: args.submission.locale } : {}),
    ...(args.submission.imagePaths.length
      ? { attachments: [...args.submission.imagePaths] }
      : {}),
    ...(args.submission.context ? { context: args.submission.context } : {}),
    ...(execution ? { execution } : {}),
  };
};

export const sha256Hex = async (value: string): Promise<string> => {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

export const browserExecutionSubmitArgs = async (args: {
  clientMsgId: string;
  conversationId: string;
  submission: PendingCloudTurnSubmission;
}): Promise<DispatchSubmitRequest> => ({
  protocol: PLACEMENT_PROTOCOL,
  idempotencyKey: args.clientMsgId,
  kind: "chat",
  ingress: "browser",
  subject: "cloud",
  conversationId: args.conversationId,
  requiredCapabilities: ["chat"],
  ...routingFields(args.submission.executionTarget),
  payload: browserExecutionPayload(args),
});

export const browserExecutionCancelArgs = (dispatchId: string) => ({
  dispatchId,
  cancelRequestId: `cancel:${dispatchId}`,
  reason: "Canceled by the user.",
});

export class BrowserExecutionStillStartingError extends Error {
  constructor() {
    super("Stella accepted that turn but is still starting it. Retry to check again.");
    this.name = "BrowserExecutionStillStartingError";
  }
}

const TERMINAL_STATES = new Set(["completed", "failed", "canceled", "blocked"]);

export type BrowserExecutionWaitResult =
  | { status: "started"; dispatch: BrowserExecutionDispatch; turnId: string }
  | { status: "computer"; dispatch: BrowserExecutionDispatch }
  | { status: "terminal"; dispatch: BrowserExecutionDispatch }
  | { status: "stale" };

const COMPUTER_STATES = new Set(["computer_claimed", "computer_accepted", "computer_running"]);
const COMPUTER_POLL_MS = 2_000;
const OFFERING_FAST_POLLS = 20;
const OFFERING_SLOW_POLL_MS = 1_000;
const OFFERING_SLOW_POLLS = Math.ceil((DISPATCH_BUSY_COMPUTER_GRACE_MS + 15_000) / OFFERING_SLOW_POLL_MS);
const COMPUTER_POLLS = 300;

export const waitForBrowserExecutionTurn = async (args: {
  dispatchId: string;
  queryStatus: (dispatchId: string) => Promise<BrowserExecutionDispatch | null>;
  isCurrentAccount: () => boolean;
  delay?: (milliseconds: number) => Promise<void>;
  attempts?: number;
}): Promise<BrowserExecutionWaitResult> => {
  const delay =
    args.delay ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds)));
  const attempts = Math.max(1, args.attempts ?? 240);
  let offeringPolls = 0;
  for (let attempt = 0; attempt < attempts; ) {
    if (!args.isCurrentAccount()) return { status: "stale" };
    const dispatch = await args.queryStatus(args.dispatchId);
    if (!args.isCurrentAccount()) return { status: "stale" };
    if (!dispatch) {
      throw new Error("That cloud turn is no longer available.");
    }
    if (TERMINAL_STATES.has(dispatch.state)) {
      return { status: "terminal", dispatch };
    }
    if (dispatch.cloudTurnId) {
      return {
        status: "started",
        dispatch,
        turnId: dispatch.cloudTurnId,
      };
    }
    if (dispatch.placement === "computer" && COMPUTER_STATES.has(dispatch.state)) {
      return await waitForComputerExecution(args, dispatch, delay);
    }
    // Still offered to a computer that is online but slow to take it: Stella keeps offering it for
    // DISPATCH_BUSY_COMPUTER_GRACE_MS, so keep watching, more slowly, instead of calling it stuck.
    if (dispatch.state === "offering" && attempt >= OFFERING_FAST_POLLS && offeringPolls < OFFERING_SLOW_POLLS) {
      offeringPolls += 1;
      await delay(OFFERING_SLOW_POLL_MS);
      continue;
    }
    attempt += 1;
    if (attempt < attempts) await delay(250);
  }
  throw new BrowserExecutionStillStartingError();
};

// A computer runs the turn and journals it itself, so there is no cloud turn to wait for:
// watch only for it ending badly, and hand back once it is plainly under way.
const waitForComputerExecution = async (
  args: {
    dispatchId: string;
    queryStatus: (dispatchId: string) => Promise<BrowserExecutionDispatch | null>;
    isCurrentAccount: () => boolean;
  },
  accepted: BrowserExecutionDispatch,
  delay: (milliseconds: number) => Promise<void>,
): Promise<BrowserExecutionWaitResult> => {
  let latest = accepted;
  for (let poll = 0; poll < COMPUTER_POLLS; poll += 1) {
    await delay(COMPUTER_POLL_MS);
    if (!args.isCurrentAccount()) return { status: "stale" };
    const dispatch = await args.queryStatus(args.dispatchId).catch(() => latest);
    if (!args.isCurrentAccount()) return { status: "stale" };
    if (!dispatch) return { status: "computer", dispatch: latest };
    latest = dispatch;
    if (TERMINAL_STATES.has(dispatch.state)) return { status: "terminal", dispatch };
    if (dispatch.cloudTurnId) {
      return { status: "started", dispatch, turnId: dispatch.cloudTurnId };
    }
  }
  return { status: "computer", dispatch: latest };
};
