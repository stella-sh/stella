import { savedAgeMs, serverNow, steadyNow } from "@stella/contracts/server-clock";
import { friendlyDeviceName } from "@stella/contracts/device-files";
import type { UpdateFailureCause, UpdateWaitCause } from "@stella/contracts/telemetry/anonymous-counts";
import {
  LEGACY_UPSTREAM_BRANCH,
  RUNE_UPSTREAM_BRANCH,
  isMissingRemoteBranch,
  upstreamBranchFromEnv,
  type UpstreamBranch,
} from "@stella/contracts/app-source-channel";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { app } from "../../../host/platform/index.ts";
import { installSetArgs } from "../../../../desktop/scripts/lib/install-set.mjs";
import {
  BackendClient,
  BackendRequestError,
  type TokenProvider,
} from "@stella/contracts/backend/client";
import {
  leaseBackendClient,
  type BackendClientLease,
} from "@stella/contracts/backend/shared-client";
import {
  UPDATE_PREPARER_STALE_MS,
  updateResultObjectTag,
  updateResultTag,
  type AppSourceRemote,
  type AppSourceUpdate,
  type AppSourceUpdateRequest,
  type AppSourceViews,
} from "@stella/contracts/backend/app-source";
import type {
  AppSourceActionResult,
  AppSourceFailure,
  AppSourceCommit,
  AppSourceConflicts,
  AppSourceDraftOffer,
  AppSourcePreparing,
  AppSourceState,
  AppSourceWaiting,
} from "@stella/contracts/desktop/app-source";
import {
  isRemoteMergeDraft,
  isStellaDraft,
  isUndoDraft,
  isUpdateDraft,
} from "@stella/contracts/desktop/app-source";
import {
  BUILTIN_MERGE_CONFIG,
  DRAFT_REF_PREFIX,
  excludeMergeTemps,
  git,
  gitRaw,
  isAncestor,
  isAncestorStrict,
  isDraftName,
  listWorktrees,
  run,
} from "@stella/node-shared/app-source/git.js";
import { removeWorktree } from "@stella/node-shared/app-source/dir-links.js";
import { DRAFT_AGENTS_DIR, installCheckoutGuard } from "./checkout-guard.js";
import { ReleaseChannel } from "./release-channel.js";
import { AutoTaker, type AutoCandidate } from "./auto-taker.js";
import { watchGitState } from "./git-watch.js";
import { markStellaUpdateRuntime, noteRunningHead, recordStellaUpdate, type StellaUpdateRecord } from "./applied-updates.js";
import type { StellaUpdateTook } from "@stella/contracts/stella-updates";
import {
  MERGE_START_GRACE_MS,
  MERGE_WAIT_MS,
  classifyMerge,
  isMerging,
  readMergeRecord,
  writeMergeRecord,
  type DispatchedAgent,
  type MergeRecord,
  type MergeStatus,
} from "./merge-record.js";
import { tokenSubject } from "../engine-account-access.js";
import type { CoveredWindow, RelaunchHold } from "./update-transition.js";
import type { RendererApplyOutcome } from "../../source/renderer-protocol.js";
import type { ApplySettleSpec, HostSwapOutcome } from "../../../host/kernel/handover.ts";
import { hostSwapHooks, type SwapHostMainRequest } from "../../../host/kernel/platform-vault.ts";
import * as checkoutMove from "../../../host/kernel/checkout-move.ts";
import type { ApplyJournal as CheckoutJournal, CheckoutGit, DepsRepair } from "../../../host/kernel/checkout-move.ts";
import { launchEnv } from "../../../host/services/ui-env.ts";
import {
  classifyChangeSet,
  classifyUpdate,
  conflictedPaths,
  interfaceOnly,
  restartsRuntime,
  runtimeChange,
  type UpdatePlan,
} from "./update-plan.js";
import {
  buildOnScratch,
  checkMergedUpdate,
  adoptBootBundles,
  prepareInstallAhead,
  stageAndClassifyDependencies,
} from "./update-gate.js";
import {
  UpdatePreparer,
  type PrepareJob,
  type PreparedUpdate,
  type ResolveLevel,
} from "./update-prepare.js";
import { dropBrokenResolutions, type ModelResolve } from "./update-merge.js";
import {
  readIntent,
  writeIntent,
  WANTED_MAX_AGE_MS,
  type Announce,
  type UpdateIntent,
  type Wanted,
} from "./update-intent.js";
import {
  mergeDraftName,
  rejectedDraftNote,
  remoteMergeBrief,
  remoteMergeDraftName,
  staleDraftBrief,
  undoBrief,
  upstreamMergeBrief,
  type AgentBrief,
} from "./app-source-briefs.js";

type AppSourceServiceOptions = {
  stellaAppDir: string;
  installed: boolean;
  handoverPending?: boolean;
  initialState?: unknown;
  broadcast: (state: AppSourceState) => void;
  isAnyWindowVisible: () => boolean;
  requestRuntimeRestart: () => void;
  /** Swaps edited built-in tools into the running runtime, or restarts it for anything else. */
  applyRuntimeChanges?: (
    paths: string[],
  ) => Promise<{ mode: "swap" | "restart"; reason?: string } | undefined> | undefined;
  applyRendererChanges: (
    paths: string[],
    options?: { reload?: boolean },
  ) => Promise<RendererApplyOutcome> | undefined;
  freshUiBuilder?: () => void;
  swapHostMain?: (req: SwapHostMainRequest) => Promise<HostSwapOutcome>;
  userQuietFor?: () => Promise<number | null>;
  /**
   * Milliseconds since the last keyboard or mouse input anywhere on this computer (system-idle.ts), or null when it
   * gives no reading. What tells a focused Stella with nobody at the computer from one in use. Owned by this service:
   * released with it (at quit and when a host swap hands over).
   */
  systemIdle?: { read(): Promise<{ ms: number; source: string } | null>; dispose(): void };
  isUserAway?: () => boolean;
  stellaFocused?: () => boolean;
  recordingOpen?: () => boolean;
  voiceActive?: () => boolean;
  dictationActive?: () => boolean;
  meetingCaptureActive?: () => Promise<boolean>;
  pendingDialogs?: () => boolean;
  replying?: () => Promise<boolean>;
  relaunch: (options?: { keepRuntime?: boolean }) => void;
  hasConnectedAccount: () => boolean;
  getBackendUrl: () => string | null;
  getAuthToken: TokenProvider;
  /** Calls `listener` when the signed-in account, its credentials or the backend may have changed; returns an unsubscribe. */
  onAccountChange?: (listener: () => void) => () => void;
  log: (event: string, data: Record<string, unknown>) => void;
  /** The fork holds this checkout's HEAD: just pushed there, or found there when the fork is fetched (at launch). */
  onForkCurrent?: (cwd: string) => void | Promise<void>;
  /**
   * Before the checkout moves onto `to` (before its journal is written): the launcher signs `to`, so the move's both
   * ends are signed versions and a move cut short is settled by the launcher at its next start, never shown as a
   * change made outside Stella. A failure stops the move.
   */
  beforeMove?: (cwd: string, to: string) => void | Promise<void>;
  afterApply?: (cwd: string) => void | Promise<void>;
  beforeAction?: (cwd: string) => void | Promise<void>;
  coverRenderer?: () => Promise<CoveredWindow | null>;
  beforeRelaunch?: () => Promise<RelaunchHold | null>;
  launcherPreparesOnRelaunch?: boolean;
  reportPrepared?: (prepared: { lockHash?: string; head?: string }) => void;
  updateScratchDir: string;
  dispatchAgentBrief?: (brief: AgentBrief) => Promise<DispatchedAgent>;
  tellAgent?: (agentId: string, messageId: string, text: string) => Promise<boolean>;
  agentRunning?: (agent: DispatchedAgent) => Promise<boolean | null>;
  getDeviceId?: () => string | null;
  modelResolve?: ModelResolve;
  /**
   * A try at a published version ended without taking it (refused for good, or given up after failing for a while):
   * for the anonymous update counts. `version` is the published commit.
   */
  onUpdateFailed?: (version: string, cause: UpdateFailureCause) => void;
  /**
   * Stella's data folder: each change kept in the checkout is recorded there (`applied-updates.ts`) for the
   * orchestrator to learn with its next message. Left out, nothing is recorded.
   */
  stellaDataDir?: string;
};

/** What an apply brings, as the orchestrator is told it once it is kept. */
type AppliedFacts = {
  source: TakeSource["kind"] | "undo";
  draft?: string;
  version?: string;
  change?: MergedChange;
  automatic?: boolean;
  undone?: string;
};

type TakeSource = {
  kind: "upstream" | "remote" | "draft";
  /** Where it came from, for the merge brief and logs only: `take` never resolves it (a fetch may move it meanwhile). */
  ref: string;
  /** The exact commit that was checked, resolved once before: this commit and no other is taken. */
  tip: string;
  /**
   * What the try was judged on. Left out: asked for here, anything may go in. `null`: judged at the moment a restart
   * would be, so anything may. A commit: its changes were judged, so what goes in must be exactly that tree. `false`:
   * judged only for handing to a task, so nothing goes in. Anything else stops the try as temporary, to be judged again.
   */
  approved?: string | null | false;
  /** The published version an update is for (`tip` may be a merge of it). */
  version?: string;
  emptyMessage: string;
  subject: string;
  trustIdenticalTree: boolean;
  brief: (
    plan: Extract<UpdatePlan, { kind: "clean" | "conflict" }>,
    head: string,
    gateOutput?: string,
  ) => AgentBrief;
  pendingDraft: string;
  pendingDraftExists: boolean;
  settle?: (to: string) => Promise<void>;
  wanted?: Wanted;
  /** The saved wanted entry this try is for: `wanted` (with `task`) replaces it only while it is still the one pending. */
  wantedFrom?: Wanted;
  /**
   * Nobody pressed anything for this try: it was judged to go in at a quiet moment, so that moment is judged again
   * right before the checkout moves (a build or a held reply can take minutes). "moment" is the automatic-update rule
   * (`quietMoment`), "quiet" the interface draft's own (no input for a moment, or no Stella window in front).
   */
  recheck?: Recheck;
  /**
   * Taken only as a fast-forward of HEAD now: an interface draft adding itself goes in exactly as it was made, and one
   * that no longer fits waits for Update instead of becoming a merge (or a merge task) nobody asked for.
   */
  fastForwardOnly?: boolean;
  /**
   * The change from another computer this try brings (`takeAccount`): kept with its merge task if it needs one, so
   * the merge's result, whenever and however it goes in, names that change for Undo and nothing else.
   */
  change?: MergedChange;
  /** Saved with the apply's journal once it moves, and settled (again, after a crash) until it is written. */
  receipt?: Receipt;
  /**
   * The automatic update this try is for (a version entry with `auto`), when it isn't `wanted` itself: nothing moves
   * and no task starts for it once automatic updates are off, unless the version was asked for since.
   */
  automatic?: Wanted;
};

/** The change from another of the account's computers that a merge task brings in, saved with that task. */
/**
 * Another computer's change as it arrives: `named` is its last commit, and `base` (when that computer recorded one) is
 * where the change began, so Undo here takes back `base..named` exactly as Undo there would.
 */
type MergedChange = { named: string; summary: string; device: string; tip: string; base?: string };

type Recheck = "moment" | "quiet";
type Moment = "away" | "unfocused" | "idle" | "quiet";
/** A moment an automatic try may go in at, or what it waits on (`waitingOn` a short key, `detail` for the log). */
type MomentJudgement = { moment: Moment; detail?: string } | { moment: null; waitingOn: string; detail: string };

const spokenMs = (ms: number) => (ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

type ApplyJournal = CheckoutJournal<Receipt>;

/**
 * What an apply records once it is kept, saved with its journal so a crash before it is written is made good at the
 * next launch or action: a draft that went in (its branch, retired only at `draftTip`, and for another computer's
 * change its merge task's named change) or a change from another computer taken directly (`change`).
 */
type Receipt = { draft?: string; draftTip?: string; change?: MergedChange };

const SHA_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const validMergedChange = (value: unknown): MergedChange | null => {
  const change = value as Partial<MergedChange> | null;
  if (!change || typeof change !== "object") return null;
  if (typeof change.named !== "string" || !SHA_PATTERN.test(change.named)) return null;
  if (typeof change.tip !== "string" || !SHA_PATTERN.test(change.tip)) return null;
  return {
    named: change.named,
    tip: change.tip,
    summary: typeof change.summary === "string" ? change.summary : "",
    device: typeof change.device === "string" ? change.device : "",
    ...(typeof change.base === "string" && SHA_PATTERN.test(change.base) && change.base !== change.named
      ? { base: change.base }
      : {}),
  };
};

const validReceipt = (value: unknown): Receipt | null => {
  const receipt = value as Partial<Receipt> | null;
  if (!receipt || typeof receipt !== "object") return null;
  const draft = typeof receipt.draft === "string" && isDraftName(receipt.draft) ? receipt.draft : undefined;
  const draftTip =
    typeof receipt.draftTip === "string" && SHA_PATTERN.test(receipt.draftTip) ? receipt.draftTip : undefined;
  const change = validMergedChange(receipt.change) ?? undefined;
  if (!(draft && draftTip) && !change) return null;
  return { ...(draft && draftTip ? { draft, draftTip } : {}), ...(change ? { change } : {}) };
};

type ForkAccess = {
  remote: string;
  branch: string;
  token: string;
  expiresAt: number;
};

type SourceAccess = {
  owner: string | null;
  fork: ForkAccess | null;
  upstream: AppSourceRemote;
};

/**
 * Git state is read when git changes (git-watch.ts), on focus and after every action; this slow pass
 * only catches what a watcher can miss (a filesystem without change events, a watcher that died).
 */
const STATE_SAFETY_POLL_MS = 5 * 60_000;
const staleAfterMs = () => UPSTREAM_STALE_MS + Math.floor(Math.random() * UPSTREAM_STALE_JITTER_MS);
const AUTO_APPLY_QUIET_MS = 1_500;
const AUTO_APPLY_RETRY_MS = 500;
const AUTO_UPDATE_POLL_MS = 5_000;
/**
 * A Stella window in front counts as left alone after this long with no keyboard or mouse input anywhere on the
 * computer: an unattended computer keeps its focus where it was (Hyprland, a Mac or a Windows desk walked away from),
 * so focus alone would hold an update that restarts Stella for good.
 */
const AWAY_IDLE_MS = 5 * 60_000;
/** The same, judged on input to Stella's own window, when the computer gives no system-wide idle time. */
const AWAY_OWN_QUIET_MS = 15 * 60_000;
/** An update still waiting on the same thing says so again this often. */
const WAIT_LOG_REPEAT_MS = 15 * 60_000;
/** An automatic merge that keeps failing for a while shows Update and the clash, so the user can take it. */
const AUTO_SHOWN_AFTER_FAILURES = 3;
const RELAUNCH_STATE_HOLD_MS = 60_000;
const SWAPS_BEFORE_RELOAD = 12;
const RELOAD_WHEN_AWAY_POLL_MS = 30_000;
const LAUNCH_SYNC_DELAY_MS = 5_000;
const TIDY_PACKAGES_DELAY_MS = 90_000;
const SYNC_RETRY_MS = 30_000;
const SYNC_RETRY_MAX_MS = 10 * 60_000;
/**
 * The release channel's push is the fast path to a new version; this is the backstop for pushes that never
 * arrive on a socket that stays up (all of a publish's notices lost). A sync that hasn't checked published
 * Stella for this long is asked for at the next safety poll, spread by up to UPSTREAM_STALE_JITTER_MS.
 */
const UPSTREAM_STALE_MS = 60 * 60_000;
const UPSTREAM_STALE_JITTER_MS = 15 * 60_000;
const RECENT_COUNT = 20;
type RecentRow = { commit: AppSourceCommit; base: string };
type HeadMove = { from: string; at: number };
type Share =
  | { kind: "merge"; merge: string }
  | { kind: "nothing" }
  | { kind: "conflict" }
  | { kind: "build" };
const SKIPPED_FILE = "stella-updates-skipped.json";
/** One file per merge draft (`<draft name>`, MergedChange JSON): the change that task brings, kept until it goes in. */
const MERGE_CHANGES_DIR = "stella-merge-changes";
const MERGE_CHANGE_KEEP_MS = 7 * 24 * 60 * 60_000;
/**
 * `<prefix><draft name>/<ms>`: the tip of a leftover merge branch Stella deleted to start that merge again.
 * A leftover merge draft folder isn't deleted at all: it is moved whole (files, index, ignored files) into
 * `<drafts>/KEPT_DRAFT_FOLDERS/<name>-<ms>` with its HEAD detached, so its branch is free for a new task.
 * Both are kept for KEPT_DRAFT_KEEP_MS.
 */
const KEPT_DRAFTS_PREFIX = "refs/stella/kept-drafts/";
const KEPT_DRAFT_FOLDERS = ".kept";
const KEPT_DRAFT_KEEP_MS = 30 * 24 * 60 * 60_000;
const UPSTREAM_MERGE_SUBJECT = "Merge the published Stella update";
const REMOTE_MERGE_SUBJECT = "Merge the changes from another computer";
const CATCH_UP_SUBJECT = "Catch up with Stella on your other computers";
/** Only a draft made here can be skipped: a version or a change from the account reaches every computer. */
const SKIP_KEY = /^draft:[0-9a-f]{40}([0-9a-f]{24})?$/;
const FORK_REF_PREFIX = "refs/remotes/stella-fork/";
const UPSTREAM_REF = "refs/remotes/stella-upstream/main";
const COMMIT_AGENTS_DIR = "stella-commits";
const CHANGE_TAG = "stella-change/";
const CHANGE_TAG_PREFIX = `refs/tags/${CHANGE_TAG}`;
const FORK_CHANGES_PREFIX = "refs/stella/fork-changes/";
/** The trailer a change tag carries its base in (`Stella-Base: <sha>`): HEAD before the change went in. */
const CHANGE_BASE_TRAILER = "Stella-Base:";
/** One file per change commit (`<sha>`, holding its base) for changes made on another computer, read from their tags. */
const CHANGE_BASES_DIR = "stella-change-bases";
const FORK_CHANGE_SCAN = 500;
const BOOTSTRAP_PATH = "/api/app-source/bootstrap";
const RESULT_REF = "refs/stella/update-result";
const INCOMING_REF = "refs/stella/incoming";
/** Where the launcher went back from after a version couldn't start (launcher's RETURNED_FROM_REF). */
const RETURNED_FROM_REF = "refs/stella/returned-from";
const CLAIM_RETRY_MS = 5 * 60_000;
const PLAN_TTL_MS = 10 * 60_000;
const APPLY_ANNOUNCE_TIMEOUT_MS = 8_000;
const MERGE_CLAIM_RENEW_MS = 20 * 60_000;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
/**
 * Failures of an update or the account's change that can pass (Stella not ready, another action running or a newer
 * version just in, a network or git error): what was asked for stays and is tried again with backoff. The rest refuse
 * it for good (nothing to bring in, the window refused it, it wouldn't start).
 */
const RETRYABLE = new Set<AppSourceFailure>(["not-ready", "in-progress", "unexpected"]);
/** `<git common dir>/<this>/<sha>`: a draft tip the window refused, with why, kept across launches. */
const REJECTED_DIR = "stella-rejected";
/** `<git common dir>/<this>/<agent id>`: tasks started for an Undo, whose drafts the user applies themselves. */
const UNDO_AGENTS_DIR = "stella-undo-agents";
const retryInMs = (failures: number) => Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS);
const ACCESS_ATTEMPTS = 5;

const requestKey = (request: AppSourceUpdateRequest) => `${request.version}:${request.at}`;

type VersionWanted = Extract<Wanted, { kind: "version" }>;

const pendingVersion = (intent: UpdateIntent): VersionWanted | null =>
  intent.wanted.find((entry): entry is VersionWanted => entry.kind === "version") ?? null;

/** The one saved request for a slot (the version, or a draft by name), whatever it carries since (like `task`). */
const sameWanted = (a: Wanted | null, b: Wanted | null) =>
  a === null || b === null
    ? a === b
    : a.at === b.at &&
      (a.kind === "version" ? b.kind === "version" && a.version === b.version : b.kind === "draft" && a.name === b.name);

const slotOf = (intent: UpdateIntent, entry: Wanted): Wanted | null =>
  entry.kind === "version"
    ? pendingVersion(intent)
    : (intent.wanted.find((other) => other.kind === "draft" && other.name === entry.name) ?? null);

const isRetryableUnavailable = (error: unknown): error is BackendRequestError =>
  error instanceof BackendRequestError && error.code === "UNAVAILABLE" && error.retryable === true;

const NO_UPSTREAM: AppSourceState["upstream"] = {
  status: "none",
  count: 0,
  subject: "",
};

const EMPTY_STATE: AppSourceState = {
  remote: { status: "none", count: 0 },
  upstream: NO_UPSTREAM,
  recent: [],
  developerCheckout: false,
  waiting: [],
  skipped: [],
  busy: false,
  autoUpdate: true,
};

type Offer = { tip: string; real: boolean; catchUp: boolean };

class PlainFailure extends Error {
  constructor(
    readonly reason: AppSourceFailure,
    message: string,
  ) {
    super(message);
  }
}

/** An automatic try stopped because automatic updates were turned off meanwhile: not a failure, nothing is counted. */
class AutomaticOff extends PlainFailure {
  constructor() {
    super("in-progress", "Automatic updates were turned off, so this update waits for Update.");
  }
}

const installsItself = (record: PreparedUpdate | null): record is PreparedUpdate & { to: string } =>
  Boolean(record?.to && (record.gate === null || record.gate.ok));

/** Automatic tries of one version that may be cut short (taken back, Stella ended) before it is left for Update. */
const AUTO_CUT_SHORT_TRIES = 2;

const reloadsWindow = (paths: string[]) =>
  paths.some((file) => file.startsWith("packages/desktop-rune/public/"));

const checkoutRefusal = () =>
  new PlainFailure(
    "unavailable",
    "Stella runs from a developer checkout here; updates don't change its working tree.",
  );

class RendererRejected extends Error {
  constructor(
    message: string,
    readonly detail: string,
  ) {
    super(message);
  }
}

/** The renderer rejected a change and putting the checkout back didn't finish: it still holds the change. */
class TakeBackIncomplete extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
    readonly left: string,
  ) {
    super("This change stopped Stella from showing, and taking it back didn't finish.");
  }
}

/**
 * How far an apply got. Until "kept" a failure puts the checkout back where it was;
 * from "kept" on the change stays (its draft branch is gone, its records are written).
 */
type ApplyPhase =
  | "planned"
  | "moved"
  | "installing"
  | "swapping"
  | "taking-back"
  | "taken-back"
  | "kept"
  | "relaunching";

type FoundDraft = Omit<AppSourceDraftOffer, "kind" | "key" | "adding" | "summary"> & {
  subject: string;
};

const deviceName = () =>
  hostname()
    .trim()
    .replace(/\.(local|localdomain|lan|home)$/i, "");

const accountDeviceName = () => hostname().trim().slice(0, 96);

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const failureOf = (error: unknown): { reason: AppSourceFailure; detail?: string } =>
  error instanceof PlainFailure
    ? { reason: error.reason }
    : error instanceof RendererRejected
      ? { reason: "taken-back", detail: error.detail }
      : error instanceof TakeBackIncomplete
        ? {
            reason: "take-back-incomplete",
            detail: `${error.left} (checkout should be ${error.from.slice(0, 12)}, change ${error.to.slice(0, 12)})`,
          }
        : { reason: "unexpected", detail: errorMessage(error) };

/** A failure that refuses a version for good, as the anonymous update counts name it. */
const updateFailureCause = (reason: AppSourceFailure | undefined): UpdateFailureCause => {
  switch (reason) {
    case "nothing":
    case "unavailable":
    case "gone":
      return "refused";
    case "would-not-start":
      return "would_not_start";
    case "taken-back":
    case "take-back-incomplete":
      return "taken_back";
    default:
      return "other";
  }
};

const RECORDING_HOLD_MAX_MS = 20 * 60_000;
const REPLY_HOLD_MAX_MS = 3 * 60_000;
const HOST_SWAP_QUIET_WAIT_MS = 30_000;

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

/**
 * Git config through the environment keeps the token out of argv.
 *
 * Fetches use protocol v2. Artifacts' v1 upload-pack answers a stateless
 * negotiation round with a bare "ACK <oid>" instead of multi_ack_detailed's
 * "ACK <oid> common", so git takes it as the final ACK, and the NAK the server
 * then puts before the pack fails as "bad band #78" (N). That happens whenever
 * a common commit turns up in a round before git runs out of haves (rounds
 * are 16+ haves), so any checkout with real history hits it. Pushes stay on
 * v1.
 */
const remoteEnv = (
  token: string,
  protocolVersion: "1" | "2",
): NodeJS.ProcessEnv => ({
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "http.extraHeader",
  GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
  GIT_CONFIG_KEY_1: "protocol.version",
  GIT_CONFIG_VALUE_1: protocolVersion,
});
const fetchEnv = (token: string) => remoteEnv(token, "2");
const pushEnv = (token: string) => remoteEnv(token, "1");

const UPSTREAM_SYNC_REASONS = new Set(["launch", "published", "stale", "update", "account", "retry"]);

type KnownRef = { sha: string; subject: string };

const statSignature = async (file: string): Promise<string> => {
  try {
    const s = await fs.stat(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "missing";
  }
};

export class AppSourceService {
  private readonly options: AppSourceServiceOptions;
  private state: AppSourceState = EMPTY_STATE;
  private publishedState = JSON.stringify(EMPTY_STATE);
  private handoverPending = false;
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;
  private relaunching = false;
  private heldForRecording = false;
  private heldForReply = false;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  private syncing = false;
  private syncWanted = false;
  private upstreamSyncWanted = true;
  private pushHeldForDraft = false;
  private renewingClaim = false;
  private syncNotBefore = 0;
  /** Wall-clock time of the last real remote upstream fetch, and when the next forced check is due. */
  private upstreamCheckedAt = Date.now();
  private upstreamStaleAfterMs = staleAfterMs();
  private syncFailures = 0;
  /** Syncs in a row whose fetch from (or push to) the account's existing fork failed; spaces out the next try. */
  private forkFailures = 0;
  /**
   * A push of this checkout's accepted commit to the fork failed and the fork doesn't hold it yet: a sync (fetch, then
   * push) is asked for until it does. Cleared only once the fork holds that commit. `pushFailures` spaces the tries.
   */
  private pushOwed = false;
  private pushFailures = 0;
  /** Syncs that found the account's fork still being made; spaces out the next look. */
  private forkWaits = 0;
  private syncTimer: NodeJS.Timeout | null = null;
  private published: string | null = null;
  private syncedFor: string | null = null;
  /**
   * The upstream branch this install follows (app-source-channel.ts): rune, where every version
   * without Electron is published. A namespace without that branch yet is followed on main until it
   * has one.
   */
  private readonly upstreamBranch: UpstreamBranch = upstreamBranchFromEnv(process.env, RUNE_UPSTREAM_BRANCH);
  private followedBranch: UpstreamBranch = this.upstreamBranch;
  private readonly releases: ReleaseChannel;
  private forkWatch: { baseUrl: string; stop: () => void } | null = null;
  private forkPushSeen: number | null = null;
  private readonly ownForkPushes = new Set<number>();
  private forkReports = 0;
  private forkPushHeld: number | null = null;
  private syncReason = "launch";
  private timers: NodeJS.Timeout[] = [];
  private backend: { baseUrl: string; lease: BackendClientLease } | null = null;
  private access: SourceAccess | null = null;
  /** Last observed account owner independent of `access` (so anonymous fast launch still sees sign-in transitions). */
  private knownOwner: string | null | undefined = undefined;
  /** The backend at this URL predates appSource.remotes, so appSource.access (which always makes a fork) is used. */
  private remotesUnsupported: string | null = null;
  private forkBranch: string | null = null;
  private forkUnrelated = false;
  private shares = new Map<string, Share>();
  private notShared: "conflict" | "build" | null = null;
  private sharing = false;
  private shareAgain = false;
  private upstreamTracked = false;
  private linkedCheckout: boolean | null = null;
  private linkedCheck: Promise<void> | null = null;
  private gitDirs: { gitDir: string; commonDir: string } | null = null;
  private stopGitWatch: (() => void) | null = null;
  private stopAccountWatch: (() => void) | null = null;
  private merge: MergeRecord | null | undefined;
  /** A merge record judged settled while its task's draft folder is still there: kept (it names the task), noted once. */
  private mergeSettledNoted: MergeRecord | null = null;
  /** When the merge record's draft was first seen finished (there to go in, not offered yet). */
  private mergeDoneSeen: { record: MergeRecord; at: number } | null = null;
  private offers = new Map<string, Offer>();
  /**
   * What the account's own Stella (the fork every computer shares) holds that this checkout doesn't, once it is
   * prepared: one account is one Stella on every computer, so it comes in by itself (`accountCandidate`).
   */
  private accountChange: {
    head: string;
    tip: string;
    /**
     * The change the arrival names (`summary` is its subject): Undo takes back that change and nothing else, from
     * `base` (where its own computer recorded it began) or else from its own commit's parent.
     */
    named: string;
    base?: string;
    summary: string;
    device: string;
  } | null = null;
  /** Ready merges of this checkout with the account's Stella (`merge-<sha12>` drafts its merge tasks finished). */
  private readyMergeDrafts = new Set<string>();
  /** The account's automatic-updates choice from `appSource.update`: null while nobody set it, undefined unheard. */
  private accountAutoUpdate: boolean | null | undefined = undefined;
  private autoUpdateSeeded = false;
  private catchingUp = false;
  private caughtUp = new Set<string>();
  private skipped: Set<string> | null = null;
  private offeredKeys: string[] = [];
  /** This host generation's lifetime: ended by `dispose` (quit) and `handOver` (a host swap). */
  private readonly life = new AbortController();
  private get disposed() {
    return this.life.signal.aborted;
  }
  /**
   * Every automatic try (interface drafts, saved requests, the account's Stella, versions): one timer, one claim, one
   * keyed backoff and done-ledger, ended with this generation. Keys: `draft:<sha>` and `account:<head>:<tip>` (done
   * for the session once they went in or were refused), `wanted:<label>`, `version:<sha>` (done lives in the intent).
   */
  private readonly auto = new AutoTaker(this.life.signal, () => this.autoCandidates(), retryInMs);
  /**
   * Handed over to the next host generation (a host swap): that generation's own service owns the checkout from then
   * on. Whatever this one still had in flight or queued must not move it, since what it remembers (its apply journal,
   * HEAD, state) is from before the swap.
   */
  private replaced = false;
  /**
   * The move a host swap handed this generation and the Kernel accepted (health check and UI swap passed). It is kept
   * whatever a journal for it still says on disk (a kept-write or read that failed, a stale copy written back), until
   * this generation begins another apply: a later settle never takes it for unfinished and puts it back.
   */
  private acceptedMove: { from: string; to: string } | null = null;
  private timeline: { last: number; startedAt: number; steps: string[] } | null =
    null;
  private readonly onFocus = () => void this.refresh();
  private readonly rejected = new Map<string, string>();
  /** Bases a fork's change tag named that aren't ancestors of the tagged commit: never kept. */
  private readonly refusedBases = new Set<string>();
  /** `setAutoUpdate(false)` calls not yet saved: automatic updates count as off meanwhile. */
  private autoUpdateTurningOff = 0;
  private readonly toldTasks = new Set<string>();
  private autoVersion: string | null = null;
  private readonly disruptions = new Map<string, boolean>();
  private reloadTimer: NodeJS.Timeout | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  private announcing = false;
  private announceFailures = 0;
  private readonly preparer: UpdatePreparer;
  /** The account's preparation of each version still being prepared, and its live Update request. */
  private readonly updates = new Map<string, AppSourceUpdate>();
  /** The account's live Update requests, as last read; `unfetchedRequests` are ones whose version isn't here yet. */
  private requests: AppSourceUpdateRequest[] = [];
  private readonly unfetchedRequests = new Set<string>();
  private incoming: Promise<void> = Promise.resolve();
  private incomingTimer: NodeJS.Timeout | null = null;
  private incomingFailures = 0;
  private knownHead: string | null = null;
  private updateWatch: { baseUrl: string; stop: () => void } | null = null;
  private intent: UpdateIntent | null = null;
  private intentLoad: Promise<UpdateIntent> | null = null;
  private intentWrites: Promise<void> = Promise.resolve();
  private autoUpdateWrites: Promise<void> = Promise.resolve();
  private plan: { paid: boolean | null; at: number } | null = null;
  private readonly claimTried = new Map<string, number>();
  private readonly reported = new Set<string>();
  private fetchingResult: string | null = null;
  /** Recorded merge results (by SHA) whose commit couldn't be fetched yet, and when to look again. */
  private readonly resultWait = new Map<string, { failures: number; at: number }>();
  /**
   * The apply in flight or left unfinished (saved in APPLY_JOURNAL_FILE before git moves anything); undefined until
   * read. `applyGen` changes whenever one starts or ends, so a publication that read HEAD around one can tell.
   */
  private applyJournal: ApplyJournal | null | undefined = undefined;
  private applyGen = 0;
  /** DEPS_REPAIR_FILE as last read or written here; undefined until read. */
  private depsOwed: boolean | undefined = undefined;
  /** The safety poll's settle is queued or running: a tick adds no second one. */
  private pollSettling = false;
  private resultUnusable: string | null = null;
  /** What each automatic try (`version:`/`draft:`/`account:` label) last waited on, for `quietMoment`'s log. */
  private readonly waits = new Map<string, { on: string; since: number; loggedAt: number }>();
  private versionReady: string | null = null;
  private versionConflicts: AppSourceConflicts | null = null;
  /**
   * The published version offered here as last read (a real upstream offer), and how far it is: being prepared, needing a
   * merge with this computer's changes, ready to go in, or anything else. Read by `updateWait`.
   */
  private offeredVersion: string | null = null;
  private offeredPhase: "preparing" | "merge" | "ready" | "other" = "other";
  // Bounded commit-keyed caches (git commits are immutable; ancestorCache cleared on ref fetches).
  private readonly ancestorCache = new Map<string, boolean>();
  private readonly draftShapeCache = new Map<string, { files: number; restart: boolean; interfaceOnly: boolean }>();
  private readonly compareRefCache = new Map<string, { status: "ahead" | "diverged"; count: number; subject: string }>();
  private publishedSetCache: { tip: string; set: Set<string> } | null = null;
  private headLogPath: string | null = null;
  private headMovesCache: { key: string; moves: Map<string, HeadMove> } | null = null;
  private recentCache: { key: string; rows: RecentRow[] } | null = null;
  private changeMetaVersion = 0;
  private cachedIdentityEnv: Promise<NodeJS.ProcessEnv | undefined> | null = null;

  constructor(options: AppSourceServiceOptions) {
    this.options = options;
    this.handoverPending = Boolean(options.handoverPending);
    if (options.initialState && typeof options.initialState === "object") {
      this.state = options.initialState as AppSourceState;
      this.publishedState = JSON.stringify(this.state);
    }
    this.preparer = new UpdatePreparer({
      cwd: options.stellaAppDir,
      root: `${options.updateScratchDir}-prepared`,
      scratch: `${options.updateScratchDir}-prepare`,
      log: options.log,
      onPrepared: () => void this.refresh(),
      onProgress: () => void this.refresh(),
      model: () => options.modelResolve ?? null,
    });
    this.releases = new ReleaseChannel({
      onPublished: (version, versions) =>
        this.onPublished(
          versions
            ? (versions[this.upstreamBranch] ?? versions[this.followedBranch] ?? null)
            : this.followedBranch === LEGACY_UPSTREAM_BRANCH
              ? version
              : null,
        ),
      log: (event, data) => options.log(event, data ?? {}),
    });
  }

  getLastPublishedState(): AppSourceState {
    return this.state;
  }

  start(options: { skipLaunchSettle?: boolean } = {}) {
    if (this.disposed || this.handoverPending || this.timers.length > 0) return;
    app.on("browser-window-focus", this.onFocus);
    const poll = setInterval(() => {
      if (this.options.isAnyWindowVisible()) void this.refresh();
      this.followAccount();
      void this.renewMergeClaim().catch((error: unknown) =>
        this.options.log("app-source.merge-claim-renew-failed", { message: errorMessage(error) }),
      );
      // A push still owed to the fork whose retry was dropped (a sync that held it while an apply was in flight, say).
      if (this.pushOwed && !this.syncWanted && !this.disposed) this.wantSync("push-retry");
      // Published Stella not fetched from the remote for a while (every push of a release lost, the socket still up):
      // force a real remote upstream check, coalesced with any sync already wanted (which keeps its backoff).
      if (
        this.options.installed &&
        !this.disposed &&
        Date.now() - this.upstreamCheckedAt >= this.upstreamStaleAfterMs
      ) {
        this.upstreamSyncWanted = true;
        if (!this.syncWanted) this.wantSync("stale");
      }
      // A kept apply whose receipt couldn't be written yet: written again, in line with every other action.
      // Packages a put-back move still owes: installed again, until they go in.
      // One at a time: an install can take minutes, and ticks must not pile retries up ahead of the user's actions.
      if (
        this.options.installed &&
        !this.pollSettling &&
        (this.applyJournal?.phase === "kept" ||
          (this.acceptedMove && this.applyJournal !== null) ||
          this.depsOwed === true)
      ) {
        this.pollSettling = true;
        this.queue = this.queue.then(() =>
          this.settleApply(this.options.stellaAppDir, false)
            .then(
              // Held while the journal stayed: what was kept goes to the fork now.
              () => this.pushToFork(),
              (error: unknown) => this.options.log("app-source.apply-settle-failed", { message: errorMessage(error) }),
            )
            .finally(() => {
              this.pollSettling = false;
            }),
        );
      }
      this.retrySync();
    }, STATE_SAFETY_POLL_MS);
    poll.unref?.();
    this.timers = [poll];
    this.stopAccountWatch = this.options.onAccountChange?.(() => this.followAccount()) ?? null;
    if (this.options.installed && this.options.launcherPreparesOnRelaunch) {
      const tidy = setTimeout(() => {
        this.queue = this.queue.then(() => this.tidyPackages());
      }, TIDY_PACKAGES_DELAY_MS);
      tidy.unref?.();
      this.timers.push(tidy);
    }
    // Copies a merge left in the checkout never read as changes made outside Stella, for this launcher too.
    if (this.options.installed) {
      const dir = this.options.stellaAppDir;
      this.queue = this.queue.then(() =>
        excludeMergeTemps(dir).catch((error: unknown) =>
          this.options.log("app-source.merge-temps-exclude-failed", { message: errorMessage(error) }),
        ),
      );
    }
    // An apply the last run left unfinished is settled before anything else moves or publishes this checkout.
    if (this.options.installed && !options.skipLaunchSettle) {
      this.queue = this.queue.then(() =>
        this.settleApply(this.options.stellaAppDir, true).catch((error: unknown) =>
          this.options.log("app-source.apply-settle-failed", { message: errorMessage(error) }),
        ),
      );
      this.queue = this.queue.then(() => this.noteRunning(this.options.stellaAppDir));
    }
    this.syncNotBefore = steadyNow() + LAUNCH_SYNC_DELAY_MS;
    this.wantSync("launch");
    void this.checkLinkedCheckout().then(() => {
      this.followBackend();
      this.watchGit();
    });
    void installCheckoutGuard(this.options.stellaAppDir, this.options.log).catch(
      (error: unknown) =>
        this.options.log("app-source.checkout-guard-failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
    );
    void this.rememberResolutions();
    void this.refresh();
  }

  private checkLinkedCheckout(): Promise<void> {
    this.linkedCheck ??= this.readLinkedCheckout();
    return this.linkedCheck;
  }

  private async readLinkedCheckout() {
    const dirs = await gitRaw(this.options.stellaAppDir, [
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
    ]).catch(() => null);
    const [gitDir = "", commonDir = ""] = dirs?.code === 0 ? dirs.stdout.trim().split("\n") : [];
    this.linkedCheckout = Boolean(gitDir && commonDir && path.resolve(gitDir) !== path.resolve(commonDir));
    if (gitDir && commonDir) this.gitDirs = { gitDir, commonDir };
    if (this.linkedCheckout) this.options.log("app-source.linked-worktree", { commonDir });
  }

  private watchGit() {
    if (this.disposed || this.stopGitWatch || !this.gitDirs) return;
    this.stopGitWatch = watchGitState(this.gitDirs.gitDir, this.gitDirs.commonDir, () => this.onGitChanged(), {
      log: this.options.log,
    });
  }

  private onGitChanged() {
    if (this.disposed) return;
    // With no window visible nothing shows the state; focusing one reads it again.
    if (this.options.isAnyWindowVisible()) void this.refresh();
    this.retrySync();
    // What a sync held while a draft was open goes once its worktree is gone, which shows up here.
    if (this.pushHeldForDraft && !this.syncWanted) {
      void listWorktrees(this.options.stellaAppDir)
        .then((trees) => {
          if (this.disposed || trees.some((tree) => tree.branch?.startsWith(DRAFT_REF_PREFIX))) return;
          if (!this.pushHeldForDraft) return;
          this.pushHeldForDraft = false;
          this.wantSync("drafted");
        })
        .catch(() => undefined);
    }
  }

  private followAccount() {
    this.followBackend();
    void this.followOwner();
  }

  private retrySync() {
    if (this.syncWanted && !this.syncTimer && steadyNow() >= this.syncNotBefore) void this.syncFork();
  }

  private backendUrl(): string | null {
    return this.options.installed && this.linkedCheckout === false
      ? this.options.getBackendUrl()
      : null;
  }

  private refuseInCheckout() {
    if (!this.options.installed) throw checkoutRefusal();
  }

  private async rememberResolutions() {
    if (!this.options.installed) return;
    const cwd = this.options.stellaAppDir;
    const [, current] = await Promise.all([
      this.commonDir(cwd)
        .then((dir) => dropBrokenResolutions(dir, this.options.log))
        .catch((error: unknown) =>
          this.options.log("app-source.rerere-scan-failed", { message: errorMessage(error) }),
        ),
      gitRaw(cwd, ["config", "--get", "rerere.enabled"]).catch(() => null),
    ]);
    if (!current || current.stdout.trim() !== "") return;
    await gitRaw(cwd, ["config", "rerere.enabled", "true"]).catch(() => undefined);
  }

  /**
   * Called by the host generation's teardown on a host swap, instead of `dispose`: this service stops like at quit,
   * and from now on refuses to move the checkout (see `assertLive`).
   */
  handOver() {
    this.replaced = true;
    this.dispose();
  }

  /**
   * Only the running generation moves the checkout. A replaced one acting on what it remembers took a kept update back
   * (#74, 2026-12-03: a second automatic try queued behind the one that swapped settled the swapped-in move as
   * unfinished from its stale apply journal and reset HEAD to the old version). Its file logger may already be closed
   * by then, so the refusal also goes to stderr, which the Kernel keeps.
   */
  private assertLive(what: string) {
    if (!this.replaced) return;
    console.error(`[app-source] refused to ${what}: this host generation was replaced by a host swap`);
    this.options.log("app-source.replaced-refused", { what });
    throw new PlainFailure("in-progress", "Stella changed version meanwhile. This is tried again on the new version.");
  }

  dispose() {
    this.life.abort();
    this.auto.stop();
    this.preparer.pause();
    this.options.systemIdle?.dispose();
    app.removeListener("browser-window-focus", this.onFocus);
    this.stopGitWatch?.();
    this.stopGitWatch = null;
    this.stopAccountWatch?.();
    this.stopAccountWatch = null;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    if (this.announceTimer) clearTimeout(this.announceTimer);
    this.announceTimer = null;
    if (this.incomingTimer) clearTimeout(this.incomingTimer);
    this.incomingTimer = null;
    this.updateWatch?.stop();
    this.updateWatch = null;
    if (this.reloadTimer) clearInterval(this.reloadTimer);
    this.reloadTimer = null;
    this.releases.dispose();
    this.forkWatch?.stop();
    this.forkWatch = null;
    this.backend?.lease.release();
    this.backend = null;
  }

  getState(): AppSourceState {
    void this.refresh();
    return this.state;
  }

  applyDraft(name: string) {
    return this.exclusive((cwd) =>
      this.takeDraft(cwd, name, isUpdateDraft(name) ? (to) => this.noteVersionIn(cwd, to) : undefined),
    );
  }

  private async isAncestorCached(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    if (ancestor === descendant) return true;
    const cacheable = SHA_PATTERN.test(ancestor) && SHA_PATTERN.test(descendant);
    const key = cacheable ? `${ancestor}:${descendant}` : "";
    if (key) {
      const cached = this.ancestorCache.get(key);
      if (cached !== undefined) return cached;
    }
    const result = await isAncestorStrict(cwd, ancestor, descendant);
    if (key) {
      if (this.ancestorCache.size >= 512) this.ancestorCache.clear();
      this.ancestorCache.set(key, result);
    }
    return result;
  }

  /** Fast worktree check: when `<commonDir>/worktrees` is absent/empty and HEAD is not a draft branch, skips spawning `git worktree list`. */
  private async listWorktreesFast(cwd: string, knownHead?: string): Promise<Awaited<ReturnType<typeof listWorktrees>>> {
    const common = await this.commonDir(cwd);
    const entries = await fs.readdir(path.join(common, "worktrees")).catch(() => [] as string[]);
    if (entries.length === 0) {
      const gitDir = this.gitDirs?.gitDir ?? common;
      const headFile = await fs.readFile(path.join(gitDir, "HEAD"), "utf8").catch(() => null);
      if (headFile !== null) {
        const trimmed = headFile.trim();
        const branch = trimmed.startsWith("ref: ") ? trimmed.slice("ref: ".length).trim() : null;
        return [{ path: cwd, head: knownHead ?? (branch ? "" : trimmed), branch }];
      }
    }
    return await listWorktrees(cwd);
  }

  /**
   * `checked` is the draft's tip as judged for an automatic install: that commit is taken, never the branch's tip now.
   * `recheck` (an automatic install) judges its moment again right before the checkout moves.
   */
  private async takeDraft(
    cwd: string,
    name: string,
    after?: (to: string) => Promise<void>,
    checked?: string,
    recheck?: Recheck,
    automatic?: Wanted,
  ) {
    if (!isDraftName(name)) throw new PlainFailure("gone", "Unknown draft.");
    const ref = `${DRAFT_REF_PREFIX}${name}`;
    const [worktrees, found] = await Promise.all([
      this.listWorktreesFast(cwd),
      gitRaw(cwd, ["log", "-1", "--format=%H%x00%s", `${ref}^{commit}`, "--"]),
    ]);
    if (worktrees.some((tree) => tree.branch === ref)) {
      throw new PlainFailure("in-progress", `The draft "${name}" is still being worked on.`);
    }
    if (found.code !== 0) {
      throw new Error(found.stderr.trim() || `git rev-parse ${ref} failed`);
    }
    const [now = "", subject = ""] = found.stdout.trim().split("\0");
    if (!now) {
      throw new Error(`git rev-parse ${ref} failed`);
    }
    // The draft moved on since it was judged for an automatic install (its task finished it again): its newer tip is
    // judged on its own moment rather than an old commit going in by itself.
    if (checked !== undefined && checked !== now) {
      throw new PlainFailure("in-progress", `The draft "${name}" changed while it was being checked.`);
    }
    const tip = checked ?? now;
    // Adding itself (no one pressed Update on it): only as it was made, and never an Undo's or a refused one.
    const unasked = recheck === "quiet";
    if (unasked) {
      if (await this.userApplies(cwd, name)) {
        throw new PlainFailure("nothing", `The draft "${name}" is an Undo the user applies themselves.`);
      }
      if (await this.rejectionOf(cwd, tip)) {
        throw new PlainFailure("nothing", `The window refused the draft "${name}" at this commit; it waits for a fix or Update.`);
      }
    }
    // A merge task's draft for another computer's change: the change it names goes in the apply's journal itself, read
    // before anything moves (a read that fails stops the try as temporary; it is never taken as "none").
    const named = isRemoteMergeDraft(name) ? await this.readMergedChange(cwd, name) : null;
    return await this.take(cwd, {
      kind: "draft",
      ref,
      tip,
      emptyMessage: "That change is already in this version.",
      subject,
      trustIdenticalTree: false,
      brief: (plan, head, gateOutput) =>
        staleDraftBrief(plan, head, name, gateOutput),
      pendingDraft: name,
      pendingDraftExists: true,
      ...(recheck ? { recheck } : {}),
      ...(unasked ? { fastForwardOnly: true } : {}),
      // The draft's own records (its named change, then its branch and agent) are the receipt: replayed after a crash.
      receipt: { draft: name, draftTip: tip, ...(named ? { change: named } : {}) },
      settle: async (to) => {
        await this.shareTaskMerge(name, to);
        await after?.(to);
      },
      wanted: { kind: "draft", name, at: Date.now() },
      ...(automatic ? { automatic } : {}),
    });
  }

  /**
   * Deletes `draft/<name>` only while it still points at `expected`, as one atomic compare-and-delete, and never under
   * a worktree working on it. False when the branch moved on, is being worked on, or is already gone.
   */
  private async dropDraftBranch(cwd: string, name: string, expected: string) {
    const ref = `${DRAFT_REF_PREFIX}${name}`;
    if ((await this.listWorktreesFast(cwd)).some((tree) => tree.branch === ref)) {
      this.options.log("app-source.draft-kept", { draft: name, reason: "drafting" });
      return false;
    }
    const result = await gitRaw(cwd, ["update-ref", "-d", ref, expected]);
    if (result.code === 0) return true;
    const now = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).stdout.trim();
    if (now) {
      this.options.log("app-source.draft-kept", {
        draft: name,
        reason: "moved",
        taken: expected.slice(0, 12),
        tip: now.slice(0, 12),
      });
    }
    return false;
  }

  /**
   * `retire` false keeps the draft's agent file: the branch moved on and its newer commits are still that agent's.
   * `base`: HEAD before the draft went in, so Undo takes back everything it brought, however many commits; the change
   * tag carries it to the account's other computers, so their Undo takes back the same commits.
   */
  private async rememberAgent(cwd: string, name: string, sha: string, retire = true, base?: string) {
    const from = path.join(await this.commonDir(cwd), DRAFT_AGENTS_DIR, name);
    const agentId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, name);
    if (!agentId) return;
    await this.writeChange(cwd, sha, agentId, false, base);
    if (retire) await fs.rm(from, { force: true });
    const tag = await gitRaw(
      cwd,
      [
        "tag",
        "--force",
        "--annotate",
        `--message=${deviceName()}`,
        ...(base && base !== sha ? [`--message=${CHANGE_BASE_TRAILER} ${base}`] : []),
        `${CHANGE_TAG}${Buffer.from(agentId).toString("hex")}`,
        sha,
      ],
      { env: await this.identityEnv(cwd) },
    );
    if (tag.code !== 0) {
      this.options.log("app-source.change-tag-failed", { message: tag.stderr.trim() });
    }
  }

  private async writeChange(cwd: string, sha: string, agentId: string, undone: boolean, base?: string) {
    const dir = path.join(await this.commonDir(cwd), COMMIT_AGENTS_DIR);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, sha),
      `${agentId}\n${undone ? "undone\n" : ""}${base ? `base ${base}\n` : ""}`,
    );
    this.changeMetaVersion += 1;
  }

  private async changeOf(cwd: string, sha: string) {
    const file = path.join(await this.commonDir(cwd), COMMIT_AGENTS_DIR, sha);
    const [agentId = "", ...rest] = (await fs.readFile(file, "utf8").catch(() => ""))
      .split("\n")
      .map((line) => line.trim());
    const base = rest.find((line) => /^base [0-9a-f]{40,64}$/.test(line))?.slice("base ".length);
    return agentId
      ? { agentId, undone: rest.includes("undone"), ...(base && base !== sha ? { base } : {}) }
      : null;
  }

  /**
   * Where the change ending at `sha` began, as recorded here or by the computer that made it; undefined when nothing
   * recorded one (a change from an older Stella), and Undo takes back only `sha` itself.
   */
  private async baseOf(cwd: string, sha: string) {
    const own = (await this.changeOf(cwd, sha))?.base;
    if (own) return own;
    if (!SHA_PATTERN.test(sha)) return undefined;
    const text = await fs
      .readFile(path.join(await this.commonDir(cwd), CHANGE_BASES_DIR, sha), "utf8")
      .catch(() => "");
    const base = text.trim();
    return SHA_PATTERN.test(base) && base !== sha ? base : undefined;
  }

  /** Keeps `base` as where another computer's change ending at `sha` began, once git shows it is an ancestor of it. */
  private async writeChangeBase(cwd: string, sha: string, base: string) {
    if (!SHA_PATTERN.test(sha) || !SHA_PATTERN.test(base) || base === sha) return false;
    if (!(await isAncestorStrict(cwd, base, sha))) return false;
    const dir = path.join(await this.commonDir(cwd), CHANGE_BASES_DIR);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, sha);
    const staging = `${file}.${process.pid}.tmp`;
    await fs.writeFile(staging, `${base}\n`);
    await fs.rename(staging, file);
    this.changeMetaVersion += 1;
    return true;
  }

  /**
   * The account's change tags as fetched from the fork: each tagged commit with the base its computer recorded (none
   * from an older Stella).
   */
  private async forkChangeTags(cwd: string) {
    const out = await git(cwd, [
      "for-each-ref",
      "--format=%(*objectname)%00%(contents:body)%01",
      FORK_CHANGES_PREFIX,
    ]);
    const tags = new Map<string, string | undefined>();
    for (const record of out.split("\x01")) {
      const [sha = "", body = ""] = record.replace(/^\n/, "").split("\0");
      if (!SHA_PATTERN.test(sha)) continue;
      const base = body
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.startsWith(CHANGE_BASE_TRAILER))
        ?.slice(CHANGE_BASE_TRAILER.length)
        .trim();
      tags.set(sha, base && SHA_PATTERN.test(base) && base !== sha ? base : undefined);
    }
    return tags;
  }

  /**
   * Keeps the base of every change the fork's tags carry, so a later tag for the same task (which moves it) or a fork
   * gone doesn't lose where an earlier change began.
   */
  private async recordForkBases(cwd: string) {
    const dir = path.join(await this.commonDir(cwd), CHANGE_BASES_DIR);
    const known = new Set(await fs.readdir(dir).catch(() => [] as string[]));
    for (const [sha, base] of await this.forkChangeTags(cwd)) {
      if (!base || known.has(sha) || this.refusedBases.has(`${sha}:${base}`)) continue;
      const kept = await this.writeChangeBase(cwd, sha, base).catch((error: unknown) => {
        this.options.log("app-source.change-base-failed", { sha: sha.slice(0, 12), message: errorMessage(error) });
        return null;
      });
      if (kept === false) {
        if (this.refusedBases.size > 256) this.refusedBases.clear();
        this.refusedBases.add(`${sha}:${base}`);
        this.options.log("app-source.change-base-refused", { sha: sha.slice(0, 12), base: base.slice(0, 12) });
      }
    }
  }

  /** The draft tip's refusal by the window, kept on disk so neither a later automatic try nor a relaunch forces it in again. */
  private async rejectionOf(cwd: string, sha: string): Promise<string | null> {
    const cached = this.rejected.get(sha);
    if (cached !== undefined) return cached;
    if (!/^[0-9a-f]{40,64}$/.test(sha)) return null;
    const text = await fs
      .readFile(path.join(await this.commonDir(cwd), REJECTED_DIR, sha), "utf8")
      .catch(() => null);
    const [message = ""] = (text ?? "").split("\n");
    if (text !== null) this.rejected.set(sha, message || "The window could not show this change.");
    return text === null ? null : this.rejected.get(sha)!;
  }

  private async rememberRejection(cwd: string, sha: string, message: string) {
    this.rejected.set(sha, message);
    const dir = path.join(await this.commonDir(cwd), REJECTED_DIR);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, sha);
    const told = (await fs.readFile(file, "utf8").catch(() => "")).includes("\ntold");
    await fs.writeFile(file, `${message.replace(/\n/g, " ")}${told ? "\ntold" : ""}\n`);
  }

  private async forgetRejection(cwd: string, sha: string) {
    this.rejected.delete(sha);
    await fs.rm(path.join(await this.commonDir(cwd), REJECTED_DIR, sha), { force: true });
  }

  /** Drops refusals no draft points at any more (the draft went in, was fixed or was deleted). */
  private async pruneRejections(cwd: string, tips: Set<string>) {
    const dir = path.join(await this.commonDir(cwd), REJECTED_DIR);
    for (const sha of await fs.readdir(dir).catch(() => [] as string[])) {
      if (tips.has(sha)) continue;
      this.rejected.delete(sha);
      await fs.rm(path.join(dir, sha), { force: true }).catch(() => undefined);
    }
  }

  /** An Undo's draft (by its name, or made by a task started for an Undo): the user applies it, never by itself. */
  private async userApplies(cwd: string, name: string, agentId?: string) {
    if (isUndoDraft(name)) return true;
    const agent = agentId ?? (await this.agentOf(cwd, DRAFT_AGENTS_DIR, name));
    if (!agent || !/^[A-Za-z0-9._:-]{1,200}$/.test(agent)) return false;
    return await fs
      .stat(path.join(await this.commonDir(cwd), UNDO_AGENTS_DIR, agent))
      .then(() => true)
      .catch(() => false);
  }

  private commonDirPath: string | null = null;
  private async commonDir(cwd: string) {
    this.commonDirPath ??= await git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    return this.commonDirPath;
  }

  private async agentOf(cwd: string, dir: string, key: string) {
    const file = path.join(await this.commonDir(cwd), dir, key);
    const agentId = (await fs.readFile(file, "utf8").catch(() => "")).trim();
    return agentId || undefined;
  }

  private async draftShape(cwd: string, head: string, sha: string) {
    const key = `${head}:${sha}`;
    let shape = this.draftShapeCache.get(key);
    if (!shape) {
      const paths = (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", `${head}...${sha}`]))
        .split("\0")
        .filter(Boolean);
      const cls = await classifyChangeSet(cwd, head, sha, paths, undefined, { canonical: false });
      shape = {
        files: paths.length,
        restart: cls.mode === "restart",
        interfaceOnly: interfaceOnly(paths),
      };
      if (!(cls.mode === "restart" && cls.transient)) {
        if (this.draftShapeCache.size >= 64) this.draftShapeCache.clear();
        this.draftShapeCache.set(key, shape);
      }
    }
    const rejected = await this.rejectionOf(cwd, sha);
    return {
      ...shape,
      ...(rejected ? { problem: rejected } : {}),
    };
  }

  undo(sha: string) {
    return this.exclusive(async (cwd) => {
      if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) {
        throw new PlainFailure("gone", "Unknown change.");
      }
      const head = await git(cwd, ["rev-parse", "HEAD"]);
      let inHead: boolean;
      try {
        inHead = await this.isAncestorCached(cwd, sha, head);
      } catch (error) {
        const exists = await gitRaw(cwd, ["cat-file", "-e", `${sha}^{commit}`]);
        if (exists.code !== 0) inHead = false;
        else throw error;
      }
      if (!inHead) {
        throw new PlainFailure("gone", "That change is not part of the current version.");
      }
      const row = (await this.readRecentCached(cwd, head)).find(
        (entry) => entry.commit.sha === sha,
      );
      const recorded = row ? undefined : await this.baseOf(cwd, sha);
      const base = row
        ? row.base
        : recorded && (await this.isAncestorCached(cwd, recorded, sha).catch(() => false))
          ? recorded
          : (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^1^{commit}`])).stdout.trim();
      if (!base) {
        throw new PlainFailure("nothing", "There is no earlier version to go back to.");
      }
      const [subject, headTree, merge] = await Promise.all([
        row ? Promise.resolve(row.commit.subject) : git(cwd, ["log", "-1", "--format=%s", sha]),
        git(cwd, ["rev-parse", `${head}^{tree}`]),
        gitRaw(cwd, [
          ...BUILTIN_MERGE_CONFIG,
          "merge-tree",
          "--write-tree",
          "--merge-base",
          sha,
          head,
          base,
        ]),
      ]);
      if (merge.code === 1) {
        return await this.dispatchUndo(
          cwd,
          { sha, base, subject, head, conflicts: conflictedPaths(merge.stdout) },
        );
      }
      if (merge.code !== 0) {
        throw new Error(merge.stderr.trim() || "Could not compute the undo.");
      }
      const tree = merge.stdout.split("\n")[0]!.trim();
      this.mark("plan");
      // Taking it back changes nothing: it is already undone (an Undo pressed again from the history, say), which is
      // what was asked. No commit is made, published or put in the arrival's place, so that one's Redo still brings
      // the change back.
      if (tree === headTree) {
        this.options.log("app-source.undo-already-done", { sha: sha.slice(0, 12) });
        return;
      }
      // The arrival this Undo or Redo flips, as it is now: it is flipped only if it is still exactly this one.
      const seen = (await this.loadIntent()).arrived;
      const receipt = seen ? { at: seen.at, sha: seen.sha, revert: seen.revert } : null;
      const revert = await git(
        cwd,
        ["commit-tree", tree, "-p", head, "-m", `Revert "${subject}"`],
        { env: await this.identityEnv(cwd) },
      );
      const revertPaths = (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", head, revert]))
        .split("\0")
        .filter(Boolean);
      const gate = await checkMergedUpdate(
        cwd,
        revert,
        this.options.updateScratchDir,
        this.options.log,
        { files: revertPaths },
      );
      this.mark("gate");
      if (!gate.ok) {
        return await this.dispatchUndo(cwd, {
          sha,
          base,
          subject,
          head,
          conflicts: [],
          buildOutput: gate.output,
        });
      }
      await this.swapIn(
        cwd,
        head,
        revert,
        async () => {
          const change = await this.changeOf(cwd, sha);
          if (change) await this.writeChange(cwd, revert, change.agentId, !change.undone);
          await this.saveIntent((intent) => {
            const arrived = intent.arrived;
            if (
              !arrived ||
              !receipt ||
              arrived.at !== receipt.at ||
              arrived.sha !== receipt.sha ||
              arrived.revert !== receipt.revert
            ) {
              return;
            }
            if (arrived.sha === sha && arrived.revert === undefined) arrived.revert = revert;
            else if (arrived.revert === sha) {
              arrived.sha = revert;
              delete arrived.revert;
            }
          });
        },
        undefined,
        undefined,
        undefined,
        {
          kind: "revert",
          undo: { sha, revert, seenArrived: receipt },
          label: `undo:${sha.slice(0, 12)}`,
          paths: revertPaths,
          applied: { source: "undo", undone: sha },
        },
      );
    });
  }

  /**
   * Takes the account's own Stella (the fork every computer shares) into this checkout. One account is one
   * Stella on every computer, so nobody asks for this: `accountCandidate` does it at a quiet moment. A
   * clash with changes made here (or a merge that doesn't build) goes to a merge task, whose result goes in
   * by itself and then reaches every computer like any change.
   */
  private async takeAccount(
    cwd: string,
    change: NonNullable<AppSourceService["accountChange"]>,
    approved: string | false,
  ) {
    if (!this.forkBranch) throw new PlainFailure("not-ready", "Your other computers' changes aren't fetched yet.");
    const ref = `${FORK_REF_PREFIX}${this.forkBranch}`;
    // The fork tip and HEAD it was prepared and judged against, never the fork ref now (a sync may have moved it).
    const tip = change.tip;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    if (head !== change.head) {
      throw new PlainFailure("in-progress", "Stella changed here while that change was being checked.");
    }
    if (await this.bringsReturnedFrom(cwd, head, ref, tip)) {
      throw new PlainFailure(
        "nothing",
        "The changes from your other computers include the version Stella went back from. They'll come with the next version.",
      );
    }
    const mergedChange: MergedChange = {
      named: change.named,
      summary: change.summary,
      device: change.device,
      tip,
      ...(change.base ? { base: change.base } : {}),
    };
    return await this.take(cwd, {
      wanted: { kind: "draft", name: remoteMergeDraftName(tip), at: Date.now() },
      kind: "remote",
      ref,
      tip,
      approved,
      recheck: "moment",
      change: mergedChange,
      emptyMessage: "Nothing new from your other computers.",
      subject: `${REMOTE_MERGE_SUBJECT} ${tip.slice(0, 12)}`,
      trustIdenticalTree: false,
      brief: (plan, head, gateOutput) =>
        remoteMergeBrief(plan, head, ref, gateOutput),
      pendingDraft: remoteMergeDraftName(tip),
      pendingDraftExists: false,
      receipt: { change: mergedChange },
    });
  }

  /** Update pressed here: this version goes onto every computer on the account. */
  async applyUpstream(): Promise<AppSourceActionResult> {
    const version = this.offeredVersion;
    const result = await this.exclusive((cwd) => this.startUpstream(cwd, false));
    // Refused for good (pressed with nothing to take isn't an update that failed): for the anonymous update counts.
    if (!result.ok && version && result.reason !== "nothing" && !RETRYABLE.has(result.reason ?? "unexpected")) {
      this.options.onUpdateFailed?.(version, updateFailureCause(result.reason));
    }
    return result;
  }

  private async startUpstream(cwd: string, auto: boolean) {
    if (!this.upstreamTracked) throw new PlainFailure("nothing", "No update is available.");
    const version = await git(cwd, ["rev-parse", "--verify", `${UPSTREAM_REF}^{commit}`]);
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    if (await isAncestor(cwd, version, head)) throw new PlainFailure("nothing", "No update is available.");
    if (await this.bringsReturnedFrom(cwd, head, UPSTREAM_REF, version)) {
      throw new PlainFailure("nothing", "No update is available.");
    }
    if (!auto) await this.announceApply(version);
    const target = await this.updateTarget(cwd, head, version);
    const prepared = await this.preparer.recordFor(head, target.tip);
    const found = prepared ?? (await this.preparer.peek(head, target.tip));
    const wanted: Wanted = { kind: "version", version, from: null, at: Date.now(), ...(auto ? { auto: true as const } : {}) };
    if (!prepared && found?.plan?.kind === "conflict") {
      const modelTried = found.resolve === "model" || Boolean(this.updates.get(version)?.unresolved);
      if (this.waitingOnOther(version, head) || (!modelTried && this.options.modelResolve)) {
        const saved = await this.want(wanted);
        if (auto && !this.automaticAllowed(wanted)) throw new AutomaticOff();
        if (saved === "unsaved") {
          throw new PlainFailure("not-ready", "Couldn't save this update on this computer.");
        }
        this.options.log("app-source.update-wanted", { version: version.slice(0, 12), auto });
        return { background: true as const };
      }
    }
    // Nobody pressed Update: what goes from here is only a merge task, never a move judged on nothing.
    return await this.takeUpstream(cwd, version, auto ? { wanted, approved: false } : {});
  }

  private async take(
    cwd: string,
    source: TakeSource,
  ): Promise<void | { background: true }> {
    const tip = source.tip;
    const [head, exists] = await Promise.all([
      git(cwd, ["rev-parse", "HEAD"]),
      gitRaw(cwd, ["cat-file", "-e", `${tip}^{commit}`]),
    ]);
    if (exists.code !== 0) {
      throw new PlainFailure("not-ready", "That change isn't here yet.");
    }
    const prepared = await this.preparer.recordFor(head, tip);
    const plan = prepared?.plan ?? (await classifyUpdate(cwd, head, tip));
    this.mark("plan");
    this.options.log("app-source.take-planned", {
      from: source.kind,
      kind: plan.kind,
      prepared: Boolean(prepared),
      ...(plan.kind === "clean"
        ? { identical: plan.identical, localChanges: plan.localChanges }
        : {}),
      ...(plan.kind === "conflict" ? { conflicts: plan.conflicts.length } : {}),
    });
    if (plan.kind === "none") throw new PlainFailure("nothing", source.emptyMessage);
    if (source.fastForwardOnly && plan.kind !== "fast-forward") {
      throw new PlainFailure("nothing", "It no longer fits the current version, so it waits for Update.");
    }
    let to = plan.kind === "fast-forward" ? plan.tip : "";
    const handOff = (brief: AgentBrief) => this.dispatchMerge(cwd, source, brief);
    if (plan.kind === "conflict" && !prepared?.to) {
      return await handOff(source.brief(plan, head));
    }
    if (plan.kind !== "fast-forward" && prepared?.to) {
      to = prepared.to;
      if (prepared.gate && !prepared.gate.ok) {
        return await handOff(source.brief(plan, head, prepared.gate.output));
      }
    } else if (plan.kind === "clean") {
      to = await git(
        cwd,
        [
          "commit-tree",
          plan.tree,
          "-p",
          head,
          "-p",
          plan.tip,
          "-m",
          source.subject,
        ],
        { env: await this.identityEnv(cwd) },
      );
      if (!(source.trustIdenticalTree && plan.identical)) {
        const gate = await checkMergedUpdate(
          cwd,
          to,
          this.options.updateScratchDir,
          this.options.log,
        );
        this.mark("gate");
        if (!gate.ok) {
          return await handOff(source.brief(plan, head, gate.output));
        }
      }
    }
    if (!(await this.approvedFor(cwd, source.approved, to))) {
      this.options.log("app-source.take-unapproved", {
        from: source.kind,
        to: to.slice(0, 12),
        approved: typeof source.approved === "string" ? source.approved.slice(0, 12) : source.approved,
      });
      throw new PlainFailure("in-progress", "What goes in changed while it was being checked. It's checked again now.");
    }
    try {
      await this.swapIn(
        cwd,
        head,
        to,
        source.settle && (() => source.settle!(to)),
        prepared,
        source.recheck,
        source.receipt,
        {
          kind: "apply",
          wanted: source.kind === "upstream" ? source.wanted : undefined,
          label: `${source.kind}:${source.pendingDraft || to.slice(0, 12)}`,
          automatic: source.automatic ?? source.wanted,
          applied: {
            source: source.kind,
            ...(source.kind === "draft" ? { draft: source.pendingDraft } : {}),
            ...(source.version ? { version: source.version } : {}),
            ...((source.change ?? source.receipt?.change) ? { change: source.change ?? source.receipt?.change } : {}),
            // Nobody pressed Update: an interface draft adding itself, or an automatic update.
            automatic:
              source.recheck === "quiet" ||
              [source.wanted, source.automatic].some((entry) => entry?.kind === "version" && entry.auto === true),
          },
        },
      );
      if (!this.disposed) await this.forgetRejection(cwd, tip);
    } catch (error) {
      if (!this.disposed && error instanceof RendererRejected) {
        await this.rememberRejection(cwd, tip, error.message);
        if (source.kind === "draft") await this.tellItsTask(cwd, source.pendingDraft, tip, error.detail);
      }
      throw error;
    }
  }

  private async approvedFor(cwd: string, approved: TakeSource["approved"], to: string) {
    if (approved === undefined || approved === null || approved === to) return true;
    if (approved === false) return false;
    const tree = async (sha: string) => (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`])).stdout.trim();
    const judged = await tree(approved);
    return judged !== "" && judged === (await tree(to));
  }

  /**
   * Takes the account's claim on merging `version` before a merge task starts,
   * so computers at the same HEAD start one task between them however close
   * together their updates arrive: the backend grants the claim to one.
   */
  private async claimMergeTask(
    cwd: string,
    version: string,
    head: string,
  ): Promise<ReturnType<AppSourceService["mergeFor"]> | "waiting"> {
    const known = this.mergeFor(version, head);
    // A claim of its own whose model merge gave up has passed on: it is taken again (or found taken) like anyone's.
    if (known === "own" || (known === "mine" && this.ownsMerge(version))) return known;
    const me = this.options.getDeviceId?.();
    const baseUrl = this.backendUrl();
    if (!me || !baseUrl || !this.options.hasConnectedAccount()) return "none";
    try {
      const { update } = await this.backendClient(baseUrl).call("appSource.claimUpdate", {
        version,
        deviceId: me,
        device: accountDeviceName(),
        base: head,
      });
      this.noteUpdate(update);
    } catch (error) {
      this.options.log("app-source.merge-claim-failed", { message: errorMessage(error) });
      // A claim that couldn't be asked for is nobody's, this computer's included: tried again with backoff. Only a
      // backend from before claims merges here as before.
      const older =
        error instanceof BackendRequestError && error.code === "NOT_FOUND" && error.message.startsWith("Unknown function");
      if (older) return "none";
      throw new PlainFailure("not-ready", "Couldn't reach your account to start merging this update.");
    }
    let owner: ReturnType<AppSourceService["mergeFor"]> | "waiting" = this.mergeFor(version, head);
    const result = this.updates.get(version)?.result ?? null;
    if (owner === "shared" && result) {
      const fetched = (await gitRaw(cwd, ["cat-file", "-e", `${result.sha}^{commit}`])).code === 0;
      if (fetched) owner = "none";
      else {
        // Merged on another computer and recorded, but its commit isn't here yet: wait for it (the fetch backs off),
        // never start a task of its own for a merge that is the account's.
        owner = "waiting";
        void this.fetchResult(version, result.sha);
      }
    }
    this.options.log("app-source.merge-task-claim", { version: version.slice(0, 12), owner });
    return owner;
  }

  private async dispatchMerge(
    cwd: string,
    source: TakeSource,
    brief: AgentBrief,
  ): Promise<{ background: true }> {
    const dispatch = this.options.dispatchAgentBrief;
    if (!dispatch) {
      throw new PlainFailure("not-ready", "Stella isn't ready to make that change yet.");
    }
    const name = source.pendingDraft;
    let draft = await this.draftOf(cwd, name);
    const current = await this.mergeRecord(cwd);
    const ownedByRecord = current?.draft === name && current.agent !== null;
    if (draft.state === "worktree") {
      // A draft folder is set aside only once the task working in it is known to have ended (or nobody owns it and it
      // sat untouched past the merge wait), never under a task that is alive or can't be reached. Set aside, not
      // deleted: moved whole, with its index and every file, so nothing a task wrote is lost.
      const owner = await this.draftOwner(cwd, name, current);
      const running = owner ? await this.agentRunning(owner) : null;
      // A task the merge record names stays the folder's owner while it can't be reached; only one known just from
      // the folder's branch (its conversation isn't recorded) falls back to how long the folder sat untouched.
      const idleMs = running === null && !ownedByRecord ? await this.draftIdleMs(draft.path) : null;
      if (running !== false && !(idleMs !== null && idleMs >= MERGE_WAIT_MS)) {
        this.options.log("app-source.merge-draft-kept", {
          draft: name,
          reason: running === true ? "working" : ownedByRecord ? "task-unreachable" : owner ? "task-unknown" : "owner-unknown",
          ...(idleMs !== null ? { idleMs: Math.round(idleMs) } : {}),
        });
        return { background: true };
      }
      const kept = await this.setDraftFolderAside(cwd, name, draft.path);
      this.options.log("app-source.orphaned-draft-dropped", {
        draft: name,
        why: running === false ? "task-ended" : "untouched",
        kept,
      });
      draft = await this.draftOf(cwd, name);
      // A task that ended before committing anything leaves its branch at HEAD: nothing of its own, so it goes and the
      // merge starts again (else it would count as a ready draft that is never offered).
      if (draft.state === "ready" && !source.pendingDraftExists && draft.tip === (await git(cwd, ["rev-parse", "HEAD"]))) {
        if (await this.dropDraftBranch(cwd, name, draft.tip)) draft = { state: "none" };
      }
    } else if (ownedByRecord && draft.state === "none" && current) {
      // A task started for this draft that hasn't made its folder yet: a second Update never starts another beside it.
      if ((await this.agentRunning(current.agent!)) !== false) {
        this.options.log("app-source.merge-draft-kept", { draft: name, reason: "starting" });
        return { background: true };
      }
    } else if (current?.draft === name && current.agent === null && Date.now() - current.since < MERGE_START_GRACE_MS) {
      // Its task is being started right now (recorded, not yet named): the same.
      this.options.log("app-source.merge-draft-kept", { draft: name, reason: "dispatching" });
      return { background: true };
    }
    if (draft.state === "stale" && !source.pendingDraftExists) {
      await this.keepDraftTip(cwd, name, draft.tip);
      if (!(await this.dropDraftBranch(cwd, name, draft.tip))) {
        // The leftover moved on or is being worked on meanwhile: judged again on the next pass, never deleted unseen.
        throw new PlainFailure("in-progress", `The draft "${name}" changed while it was being replaced.`);
      }
      this.options.log("app-source.leftover-draft-dropped", { draft: name });
      draft = { state: "none" };
    }
    let agent: DispatchedAgent | null = null;
    if (source.pendingDraftExists || draft.state === "none") {
      if (source.kind === "upstream") {
        const head = await git(cwd, ["rev-parse", "HEAD"]);
        const owner = await this.claimMergeTask(cwd, source.version ?? source.tip, head);
        if (owner === "waiting") {
          // A temporary failure: the try backs off, and the result's fetch brings it back as soon as it lands.
          throw new PlainFailure("not-ready", "Another of your computers merged this update; it goes in once it arrives here.");
        }
        if (owner === "shared") {
          if (source.wanted?.kind === "version") {
            const { task: _task, ...entry } = source.wanted;
            await this.want(entry, source.wantedFrom);
          }
          return { background: true };
        }
        if (owner === "own") {
          brief = { ...brief, description: `${brief.description} (${friendlyDeviceName(accountDeviceName())})` };
        }
      }
      // Saved before the task starts: its draft names this change whenever it goes in (read into its apply journal).
      if (source.kind === "remote" && source.change) await this.saveMergedChange(cwd, name, source.change);
      const automatic = source.automatic ?? source.wanted;
      const stopped = () => {
        this.options.log("app-source.auto-update-stopped", { draft: name, at: "dispatch" });
        return new AutomaticOff();
      };
      if (!this.automaticAllowed(automatic)) throw stopped();
      // The merge is recorded before its task starts: a crash (or a failed write) between the two leaves this draft
      // known as a merge's, never as a leftover anyone may clear. The task is named once it has started.
      const before = current;
      if (!(await this.setMerge(cwd, { draft: name, from: source.kind, tip: "tip" in draft ? draft.tip : "", since: Date.now(), agent: null }))) {
        throw new PlainFailure("not-ready", "Couldn't record the merge on this computer.");
      }
      try {
        // Judged again after the last wait: automatic updates turned off meanwhile start no task.
        if (!this.automaticAllowed(automatic)) throw stopped();
        agent = await dispatch(brief);
      } catch (error) {
        await this.setMerge(cwd, before ?? null);
        throw error;
      }
      this.options.log("app-source.brief-dispatched", {
        from: source.kind,
        draft: name,
      });
    }
    await this.setMerge(cwd, {
      draft: name,
      from: source.kind,
      tip: "tip" in draft ? draft.tip : "",
      since: Date.now(),
      agent,
    });
    // Only now, with the task started and its merge record written, is the entry saved as having one (`task`): a
    // dispatch that throws leaves it as it was, so the next pass dispatches again (with backoff).
    if (source.wanted) await this.want(source.wanted, source.wantedFrom);
    return { background: true };
  }

  private async draftOf(
    cwd: string,
    name: string,
  ): Promise<
    | { state: "worktree"; path: string }
    | { state: "ready" | "stale"; tip: string }
    | { state: "none" }
  > {
    const ref = `${DRAFT_REF_PREFIX}${name}`;
    const tree = (await listWorktrees(cwd)).find((entry) => entry.branch === ref);
    if (tree) return { state: "worktree", path: tree.path };
    const tip = (
      await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
    ).stdout.trim();
    if (!tip) return { state: "none" };
    return { state: (await isAncestor(cwd, "HEAD", tip)) ? "ready" : "stale", tip };
  }

  /**
   * Keeps the account's claim on a merge this computer's task is still working on, so it lasts as long as the task does
   * rather than passing to another computer at the same starting point, which would start the same merge again.
   */
  private async renewMergeClaim() {
    if (this.disposed || this.renewingClaim) return;
    const me = this.options.getDeviceId?.();
    const baseUrl = this.backendUrl();
    if (!me || !baseUrl || !this.options.hasConnectedAccount()) return;
    const record = await this.mergeRecord(this.options.stellaAppDir);
    if (!record?.agent || record.from !== "upstream") return;
    const update = [...this.updates.values()].find((entry) => mergeDraftName(entry.version) === record.draft);
    const preparer = update?.preparer;
    if (!update || !preparer || !this.ownsMerge(update.version)) return;
    // Renewed for as long as the task is alive, however long it takes (liveness, not age, ends a merge).
    if (serverNow() - preparer.at < MERGE_CLAIM_RENEW_MS) return;
    this.renewingClaim = true;
    try {
      if ((await this.agentRunning(record.agent)) !== true) return;
      const { update: renewed } = await this.backendClient(baseUrl).call("appSource.claimUpdate", {
        version: update.version,
        deviceId: me,
        device: accountDeviceName(),
        base: preparer.base,
      });
      this.noteUpdate(renewed);
      this.options.log("app-source.merge-claim-renewed", {
        version: update.version.slice(0, 12),
        held: renewed.preparer?.deviceId === me,
      });
    } finally {
      this.renewingClaim = false;
    }
  }

  private async agentRunning(agent: DispatchedAgent) {
    return (await this.options.agentRunning?.(agent).catch(() => null)) ?? null;
  }

  private async mergeRecord(cwd: string) {
    if (this.merge === undefined) this.merge = await readMergeRecord(await this.commonDir(cwd));
    return this.merge;
  }

  private async setMerge(cwd: string, record: MergeRecord | null) {
    this.merge = record;
    this.mergeSettledNoted = null;
    return await writeMergeRecord(await this.commonDir(cwd), record).then(
      () => true,
      (error: unknown) => {
        this.options.log("app-source.merge-record-failed", { message: errorMessage(error) });
        return false;
      },
    );
  }

  /**
   * The task working on draft `name`: the merge record's while it names that draft, else the agent whose shell made
   * the draft's branch (`stella-drafts/<name>`, written by the ref hook), looked up in the conversation Stella has open.
   */
  private async draftOwner(cwd: string, name: string, record: MergeRecord | null): Promise<DispatchedAgent | null> {
    if (record?.draft === name && record.agent) return record.agent;
    const threadId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, name);
    return threadId ? { conversationId: "", threadId } : null;
  }

  /**
   * How long nothing in a draft folder has changed: its git files (index, HEAD, reflog) and every file it changed or
   * added. Null when that can't be read (judged as in use).
   */
  private async draftIdleMs(dir: string): Promise<number | null> {
    try {
      const [gitDir, status] = await Promise.all([
        git(dir, ["rev-parse", "--path-format=absolute", "--git-dir"]),
        // No optional locks: a plain status refreshes the draft's index, which would read as the folder being in use.
        gitRaw(dir, ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"]),
      ]);
      if (status.code !== 0) return null;
      const files = [
        dir,
        path.join(gitDir, "index"),
        path.join(gitDir, "HEAD"),
        path.join(gitDir, "logs", "HEAD"),
        ...status.stdout
          .split("\0")
          .filter((entry) => entry.length > 3)
          .map((entry) => path.join(dir, entry.slice(3))),
      ];
      let newest = 0;
      for (const file of files) {
        const stat = await fs.lstat(file).catch(() => null);
        if (stat) newest = Math.max(newest, stat.mtimeMs);
      }
      return newest > 0 ? Math.max(0, Date.now() - newest) : null;
    } catch {
      return null;
    }
  }

  /** Keeps a leftover merge branch's tip under `refs/stella/kept-drafts/` before it is deleted. */
  private async keepDraftTip(cwd: string, name: string, tip: string) {
    const now = Date.now();
    const kept = await gitRaw(cwd, ["update-ref", `${KEPT_DRAFTS_PREFIX}${name}/${now}`, tip]);
    if (kept.code !== 0) {
      this.options.log("app-source.draft-keep-failed", { draft: name, message: kept.stderr.trim() });
      throw new PlainFailure("not-ready", `Couldn't keep the leftover draft "${name}", so it was left as it is.`);
    }
    await this.pruneKeptDrafts(cwd, now);
  }

  /**
   * Moves a leftover merge draft folder whole into `<drafts>/.kept/<name>-<ms>` (git keeps it registered, with its own
   * index, files and ignored files) and detaches its HEAD there, so `draft/<name>` is free for a new task while nothing
   * the old one left is touched. Throws a temporary failure when it can't be moved (a process holding it open on
   * Windows, say): then it stays where it is.
   */
  private async setDraftFolderAside(cwd: string, name: string, dir: string) {
    const now = Date.now();
    const target = path.join(path.dirname(dir), KEPT_DRAFT_FOLDERS, `${name}-${now}`);
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      const head = await git(dir, ["rev-parse", "HEAD"]);
      // The folder's own HEAD (per worktree): its index and files stay as they are.
      await git(dir, ["update-ref", "--no-deref", "-m", "Stella: set aside, its task ended", "HEAD", head]);
      const moved = await gitRaw(cwd, ["worktree", "move", dir, target]);
      if (moved.code !== 0) {
        // Not moved: back on its branch where it was, as it was.
        await gitRaw(dir, ["symbolic-ref", "HEAD", `${DRAFT_REF_PREFIX}${name}`]);
        throw new Error(moved.stderr.trim() || "git worktree move failed");
      }
    } catch (error) {
      this.options.log("app-source.draft-keep-failed", { draft: name, message: errorMessage(error) });
      throw new PlainFailure("not-ready", `Couldn't set aside the leftover draft "${name}", so it was left as it is.`);
    }
    await this.pruneKeptDrafts(cwd, now).catch((error: unknown) =>
      this.options.log("app-source.kept-drafts-prune-failed", { message: errorMessage(error) }),
    );
    return target;
  }

  private async pruneKeptDrafts(cwd: string, now: number) {
    const refs = (await gitRaw(cwd, ["for-each-ref", "--format=%(refname)", KEPT_DRAFTS_PREFIX])).stdout
      .split("\n")
      .filter(Boolean);
    for (const ref of refs) {
      const at = Number(ref.slice(ref.lastIndexOf("/") + 1));
      if (Number.isFinite(at) && now - at > KEPT_DRAFT_KEEP_MS) await gitRaw(cwd, ["update-ref", "-d", ref]);
    }
    for (const tree of await listWorktrees(cwd)) {
      if (tree.branch || path.basename(path.dirname(tree.path)) !== KEPT_DRAFT_FOLDERS) continue;
      const at = Number(path.basename(tree.path).slice(path.basename(tree.path).lastIndexOf("-") + 1));
      if (Number.isFinite(at) && now - at > KEPT_DRAFT_KEEP_MS) await removeWorktree(cwd, tree.path);
    }
  }

  private async mergeStatus(
    cwd: string,
    head: string,
    worktreeBranches: Set<string | null>,
    offered: (name: string) => boolean,
    knownRefs?: Map<string, KnownRef>,
  ): Promise<{ record: MergeRecord; status: MergeStatus } | null> {
    const saved = await this.mergeRecord(cwd);
    if (!saved) {
      await this.releaseOrphanTasks(cwd, worktreeBranches, knownRefs);
      return null;
    }
    const now = Date.now();
    const record = saved.since > now ? { ...saved, since: now } : saved;
    if (record !== saved) await this.setMerge(cwd, record);
    const ref = `${DRAFT_REF_PREFIX}${record.draft}`;
    const tip =
      knownRefs
        ? (knownRefs.get(ref)?.sha ?? null)
        : (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).stdout.trim() || null;
    const worktree = worktreeBranches.has(ref);
    const descendsFromHead = tip !== null && (await this.isAncestorCached(cwd, head, tip));
    const settledByGit = !worktree && tip !== null && (descendsFromHead || record.from !== "draft" || tip !== record.tip);
    if (!worktree && tip !== null && descendsFromHead) {
      if (this.mergeDoneSeen?.record !== record) this.mergeDoneSeen = { record, at: now };
    } else if (this.mergeDoneSeen?.record === record) {
      this.mergeDoneSeen = null;
    }
    const status = classifyMerge(record, {
      worktree,
      tip,
      descendsFromHead,
      offered: offered(record.draft),
      agentRunning: record.agent && !settledByGit ? await this.agentRunning(record.agent) : null,
      doneFor: this.mergeDoneSeen?.record === record ? now - this.mergeDoneSeen.at : 0,
      now,
    });
    if (isMerging(status) && this.mergeSettledNoted === record) this.mergeSettledNoted = null;
    if (!isMerging(status) && this.merge === record && this.mergeSettledNoted !== record) {
      this.options.log("app-source.merge-settled", {
        draft: record.draft,
        status,
        ms: Date.now() - record.since,
        ...(worktree ? { folderKept: true } : {}),
      });
      // What the task was started for is released first, and the record (the evidence of it) retired only once that
      // is on disk: a crash or a failed write in between is released again at the next pass.
      const released =
        record.from !== "upstream" || status === "ready" || ((await this.dropAutoWanted()) && (await this.releaseEndedTask(record)));
      if (released) {
        if (worktree) {
          // Its draft folder is still there: the record stays, naming the task, so the folder is only ever set aside
          // once that task is known to have ended (`dispatchMerge`).
          this.mergeSettledNoted = record;
        } else {
          await this.setMerge(cwd, null);
        }
      }
    }
    return { record, status };
  }

  private async dispatchUndo(
    cwd: string,
    args: {
      sha: string;
      base: string;
      subject: string;
      head: string;
      conflicts: string[];
      buildOutput?: string;
    },
  ): Promise<{ background: true }> {
    const dispatch = this.options.dispatchAgentBrief;
    if (!dispatch) {
      throw new PlainFailure("not-ready", "Stella isn't ready to undo that yet.");
    }
    const { threadId } = await dispatch(undoBrief(args));
    if (/^[A-Za-z0-9._:-]{1,200}$/.test(threadId)) {
      const dir = path.join(await this.commonDir(cwd), UNDO_AGENTS_DIR);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, threadId), `${args.sha}\n`);
    }
    this.options.log("app-source.brief-dispatched", {
      from: "undo",
      sha: args.sha,
      conflicts: args.conflicts.length,
      build: args.buildOutput !== undefined,
    });
    return { background: true };
  }


  private exclusive(
    task: (cwd: string) => Promise<void | { background: true }>,
  ): Promise<AppSourceActionResult> {
    if (!this.options.installed) {
      const refusal = checkoutRefusal();
      return Promise.resolve({ ok: false, error: refusal.message, ...failureOf(refusal) });
    }
    if (this.handoverPending) {
      const pending = new PlainFailure("in-progress", "An update swap is currently finishing.");
      return Promise.resolve({ ok: false, error: pending.message, ...failureOf(pending) });
    }
    const requestedAt = performance.now();
    const result = this.queue.then(async (): Promise<AppSourceActionResult> => {
      if (this.disposed) {
        // Queued behind an action that swapped this generation out (or behind quit): it never starts here. The next
        // generation judges the same thing afresh from what is on disk.
        if (this.replaced) console.error("[app-source] a queued action was dropped: this host generation was replaced");
        const gone = new PlainFailure("in-progress", "Stella changed version meanwhile. This is tried again on the new version.");
        return { ok: false, error: gone.message, ...failureOf(gone) };
      }
      this.timeline = { startedAt: requestedAt, last: requestedAt, steps: [] };
      await this.waitForRecording();
      this.mark("queued");
      this.setBusy(true);
      this.preparer.pause();
      try {
        // A move left torn or unfinished is put back first: nothing goes in on top of it.
        if (!(await this.settleApply(this.options.stellaAppDir, false))) {
          throw new PlainFailure("in-progress", "The last change is still being finished. It's tried again shortly.");
        }
        await this.options.beforeAction?.(this.options.stellaAppDir);
        this.mark("verify");
        const outcome = await task(this.options.stellaAppDir);
        if (this.disposed) {
          this.logTimeline("host-swapped");
          return { ok: true, ...(outcome ?? {}) };
        }
        this.pushToFork();
        this.logTimeline(outcome ? "background" : "applied");
        return { ok: true, ...(outcome ?? {}) };
      } catch (error) {
        this.options.log("app-source.action-failed", {
          message: errorMessage(error),
        });
        this.logTimeline("failed");
        return { ok: false, error: errorMessage(error), ...failureOf(error) };
      } finally {
        this.timeline = null;
        if (!this.disposed) {
          this.setBusy(false);
          this.preparer.resume();
          void this.refresh();
        }
      }
    });
    this.queue = result;
    return result;
  }

  private mark(step: string) {
    const timeline = this.timeline;
    if (!timeline) return;
    const now = performance.now();
    timeline.steps.push(`${step} ${Math.round(now - timeline.last)}`);
    timeline.last = now;
  }

  private logTimeline(outcome: string) {
    const timeline = this.timeline;
    if (!timeline || timeline.steps.length === 0) return;
    this.options.log("app-source.timing", {
      outcome,
      totalMs: Math.round(performance.now() - timeline.startedAt),
      steps: timeline.steps.join(" | "),
    });
    timeline.steps = [];
  }

  private async swapIn(
    cwd: string,
    from: string,
    to: string,
    settle?: () => Promise<void>,
    prepared?: PreparedUpdate | null,
    recheck?: Recheck,
    receipt?: Receipt,
    meta?: {
      kind?: "apply" | "revert";
      wanted?: Wanted;
      undo?: ApplySettleSpec["undo"];
      label?: string;
      paths?: string[];
      automatic?: Wanted;
      applied?: AppliedFacts;
    },
  ) {
    const paths =
      meta?.paths ??
      (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", from, to]))
        .split("\0")
        .filter(Boolean);
    this.mark("diff");
    const cls = await classifyChangeSet(cwd, from, to, paths, undefined, { canonical: true });
    const install = cls.hasDeps;
    let mode: "restart" | "host-swap" | "ui-or-runtime" = cls.mode;
    let restartReason = cls.mode === "restart" ? cls.reason : "";

    // If the preparer already ran Stage-2 dependency inspection on `to`, reuse its result.
    const preparedMatches = Boolean(prepared && prepared.to === to);
    const checked = Boolean(preparedMatches && prepared?.bundles);
    // The version's boot bundles, built by its check, for a relaunch without new packages to take over.
    let bootBundles = !install && preparedMatches ? prepared?.bootBundles : undefined;
    if (mode === "host-swap" && install && preparedMatches && prepared?.depsPureJs === false) {
      mode = "restart";
      restartReason = prepared.depsReason ?? "non-pure-js-dependency";
    }

    // Stage 2: for pure-JS dep changes, run background staging install + binary/lifecycle-script scan
    // AND build-check against staged `node_modules` BEFORE moving HEAD!
    if (mode === "host-swap" && install) {
      const needStage = !(preparedMatches && prepared?.depsPureJs === true && checked);
      if (needStage) {
        const staged = await stageAndClassifyDependencies({
          cwd,
          to,
          scratch: `${this.options.updateScratchDir}-deps-stage`,
          targets: cls.mode === "host-swap" ? cls.depTargets : [],
          allowEmptyForRemovalOnly: cls.mode === "host-swap" && cls.depRemovedCount > 0,
          log: this.options.log,
          background: false,
        });
        this.mark("stage-deps");
        if (!staged.ok) {
          this.options.log("app-source.apply-stage-deps-failed", { to: to.slice(0, 12), output: staged.output });
          throw new PlainFailure("would-not-start", "This version's dependencies failed to install, so it wasn't applied.");
        }
        if (!staged.pureJs) {
          mode = "restart";
          restartReason = staged.reason;
          this.options.log("app-source.dep-fallback-restart", { to: to.slice(0, 12), reason: staged.reason });
        } else {
          try {
            if (!checked) {
              const built = await buildOnScratch({
                cwd,
                commit: to,
                scratch: `${this.options.updateScratchDir}-apply`,
                nodeModulesSource: staged.stagedDir,
              });
              this.mark("build");
              if (!built.ok) {
                this.options.log("app-source.apply-build-failed", { to: to.slice(0, 12), output: built.output });
                throw new PlainFailure("would-not-start", "This version of Stella would not start, so it wasn't applied.");
              }
            }
          } finally {
            await staged.cleanup();
          }
        }
      }
    } else if ((mode === "restart" || mode === "host-swap") && !checked) {
      const built = await buildOnScratch({
        cwd,
        commit: to,
        scratch: `${this.options.updateScratchDir}-apply`,
        ...(mode === "restart" && !install
          ? { keepBootBundles: { into: `${this.options.updateScratchDir}-boot-bundles`, env: launchEnv(), log: this.options.log } }
          : {}),
      });
      if (built.ok && built.bootBundles) bootBundles = built.bootBundles;
      this.mark("build");
      if (!built.ok) {
        this.options.log("app-source.apply-build-failed", { to: to.slice(0, 12), output: built.output });
        throw new PlainFailure("would-not-start", "This version of Stella would not start, so it wasn't applied.");
      }
    }

    // Fall back to restart if host swapper isn't available (e.g. headless mode without swapper).
    if (mode === "host-swap" && !this.options.swapHostMain) {
      mode = "restart";
      restartReason = "host-swapper-unavailable";
    }

    let restart = mode === "restart";
    const visible =
      mode === "ui-or-runtime" &&
      paths.some(
        (file) =>
          !file.startsWith("packages/runtime/") &&
          !file.startsWith("packages/node-shared/") &&
          !file.startsWith("packages/desktop/"),
      );
    const covering = visible ? this.options.coverRenderer?.() ?? null : null;
    let phase: ApplyPhase = "planned";
    let installedDeps = false;
    let holding: Promise<RelaunchHold | null> | null = null;
    if (!recheck && (restart || mode === "host-swap")) {
      const quiet = await this.waitForHostQuiet();
      if (quiet.waited) this.mark("host-quiet");
      if (quiet.stillBusyReason) {
        this.options.log("app-source.host-swap-deferred-media", {
          to: to.slice(0, 12),
          reason: quiet.stillBusyReason,
        });
        throw new PlainFailure(
          "in-progress",
          `${quiet.stillBusyReason} The update will be retried once it finishes.`,
        );
      }
    }
    if ((restart || mode === "host-swap") && (install || cls.hasRuntime) && (await this.waitForReply())) {
      this.mark("reply");
    }
    // The window's UI watcher stays off while the checkout moves under a restart or host swap: otherwise the running
    // host rebuilds the new UI from a half-written tree and draws it on the old host, and the relaunch hold's capture
    // waits behind that rebuild and times out (seen on Windows, #66 -> #67). A relaunch keeps it off for good.
    const pausesWatcher = restart || mode === "host-swap";
    try {
      // The last point before anything changes: an automatic try goes in only if its moment still holds (the user
      // may have come back to Stella while it was built or held), and is judged again later otherwise.
      const passed = recheck ? await this.momentPassed(recheck, restart || cls.hasRuntime || reloadsWindow(paths)) : null;
      if (passed) {
        this.options.log("app-source.moment-passed", { to: to.slice(0, 12), recheck, why: passed });
        throw new PlainFailure("in-progress", "Stella came back into use before this could go in. It goes in at the next quiet moment.");
      }
      if (!recheck && (restart || mode === "host-swap")) {
        const busyNow = await this.activeHostActivityReason();
        if (busyNow) {
          this.options.log("app-source.host-swap-deferred-media", { to: to.slice(0, 12), reason: busyNow });
          throw new PlainFailure("in-progress", `${busyNow} The update will be retried once it finishes.`);
        }
      }
      // Read with nothing awaited before the move: automatic updates turned off at any point until now (here, on the
      // account, or still being saved) stop an automatic try; one asked for since goes ahead.
      if (!this.automaticAllowed(meta?.automatic)) {
        this.options.log("app-source.auto-update-stopped", { to: to.slice(0, 12), at: "move" });
        throw new AutomaticOff();
      }
      if (pausesWatcher) hostSwapHooks.uiBridge?.setWatcherPaused?.(true);
      await this.moveHead(cwd, from, to, receipt, paths, () => this.automaticAllowed(meta?.automatic));
      phase = "moved";
      this.mark("sign");
      // The receipt first; the journal (kept until then) goes only once it is written, so a crash in between is
      // settled again at the next launch or action.
      const settled = async () => {
        const written = await this.settleReceipt(cwd, from, to, receipt);
        await (settle?.() ?? Promise.resolve()).catch((error: unknown) =>
          this.options.log("app-source.settle-failed", { message: errorMessage(error) }),
        );
        if (written) await this.endApply(cwd);
      };

      // Zero-restart Host+Main (+ optional pure-JS deps + optional UI) hot swap!
      if (mode === "host-swap" && this.options.swapHostMain) {
        if (install) {
          // Armed before any package changes; one that can't be armed stops the apply here, nothing installed.
          await this.armDeps(cwd, { why: `installing ${to.slice(0, 12)}'s packages`, from, to });
          phase = "installing";
          await this.installPureJs(cwd);
          installedDeps = true;
          this.mark("install-pure-js");
        }
        phase = "swapping";
        const settleSpec: ApplySettleSpec = {
          kind: meta?.kind ?? "apply",
          from,
          to,
          paths,
          hasUiChanges: cls.hasUi,
          hasRuntimeChanges: cls.hasRuntime,
          hasDepChanges: install,
          ...(receipt ? { receipt } : {}),
          ...(meta?.wanted ? { wanted: meta.wanted } : {}),
          ...(meta?.undo ? { undo: meta.undo } : {}),
          ...(meta?.label ? { label: meta.label } : {}),
        };
        // Written by the generation that takes over, once it accepts the move and before it refreshes the runtime: one
        // writer, and the record is there for whatever says how the runtime took it.
        const applied = await this.describeApplied(cwd, from, to, meta?.applied, cls.hasRuntime || install ? "runtime" : "in-place");
        if (applied) settleSpec.applied = applied;
        const swapOutcome = await this.options.swapHostMain({
          reason: meta?.label ?? `apply:${to.slice(0, 12)}`,
          paths,
          settle: settleSpec,
          hasUiChanges: cls.hasUi,
          hasDepChanges: install,
          freshBuilder: install || (cls.mode === "host-swap" && cls.hasBuildScripts),
          rollbackSpec: {
            cwd,
            from,
            to,
            installedDeps,
            installArgs: installSetArgs(cwd),
          },
        });
        this.mark("host-swap");
        if (swapOutcome.ok) {
          phase = "kept";
          return;
        }
        if (swapOutcome.fallback === "rolled-back") {
          phase = "taken-back";
          throw new RendererRejected(
            "This change stopped Stella from running, so it was taken back.",
            swapOutcome.reason,
          );
        }
        if (swapOutcome.fallback === "deferred") {
          // Deferred BEFORE Gen N teardown (live media or active calls/wire sends): roll back git + deps
          // cleanly without touching the live renderer, and mark retryable (`in-progress`).
          phase = installedDeps ? "installing" : "moved";
          throw new PlainFailure("in-progress", swapOutcome.reason);
        }
        if (swapOutcome.fallback === "failed") {
          // Failed in Phase 1 (before Gen N was torn down): catch block rolls back checkout + deps cleanly
          // without touching the live renderer!
          phase = installedDeps ? "installing" : "moved";
          throw new RendererRejected(
            "This change stopped Stella from running, so it was taken back.",
            swapOutcome.reason,
          );
        }
        // If Gen N was already torn down and Kernel initiated emergency relaunch on unrecoverable rollback,
        // NEVER fall through into `if (restart)` (which would mark the failed commit as kept!).
        if (this.disposed) {
          phase = "relaunching";
          throw new Error(swapOutcome.reason);
        }
        // Pre-teardown `fallback === "restart"` (e.g. HANDOVER_SCHEMA mismatch): fall through to normal relaunch!
        restart = true;
        restartReason = swapOutcome.reason;
        this.options.log("app-source.host-swap-fallback-restart", {
          to: to.slice(0, 12),
          reason: swapOutcome.reason,
        });
      }

      if (restart) {
        holding = this.options.beforeRelaunch?.() ?? Promise.resolve(null);
        if (install && !installedDeps) {
          await this.armDeps(cwd, { why: `installing ${to.slice(0, 12)}'s packages`, from, to });
          phase = "installing";
          await this.install(cwd);
          installedDeps = true;
          this.mark("install");
        }
        const lockHash =
          install && this.options.launcherPreparesOnRelaunch
            ? createHash("sha256")
                .update(await fs.readFile(path.join(cwd, "bun.lock")))
                .digest("hex")
            : undefined;
        phase = "kept";
        await this.journalPhase(cwd, "kept");
        // Kept on the packages installed above: none are owed.
        if (install) await this.dischargeDeps(cwd, "kept");
        this.options.log("app-source.applied", {
          files: paths.length,
          mode: "restart",
          ...(restartReason ? { reason: restartReason } : {}),
        });
        // Written before the relaunch: the runtime that comes back tells the orchestrator.
        await this.recordApplied(cwd, from, to, meta?.applied, "relaunch");
        const settling = settled();
        // The checkout takes over the boot bundles its check built, beside the launcher's prepare, so the
        // relaunch opens from them; with new packages they were built against the old ones and are left.
        const adopting = bootBundles && !install ? adoptBootBundles(cwd, bootBundles, this.options.log) : null;
        const setUp = this.options.launcherPreparesOnRelaunch
          ? await prepareInstallAhead(cwd, this.options.log)
          : false;
        this.mark("prebuild");
        if (adopting) {
          await adopting;
          this.mark("boot-bundles");
        }
        if (this.options.launcherPreparesOnRelaunch) {
          this.options.reportPrepared?.({
            ...(lockHash ? { lockHash } : {}),
            ...(setUp ? { head: to } : {}),
          });
        }
        await settling;
        await (await holding)?.commit().catch((error: unknown) =>
          this.options.log("app-source.hold-commit-failed", { message: errorMessage(error) }),
        );
        this.mark("hold");
        phase = "relaunching";
        this.logTimeline("relaunch");
        this.holdStateForRelaunch();
        this.options.relaunch({ keepRuntime: !install && !restartsRuntime(paths) });
        return;
      }

      if (cls.mode === "ui-or-runtime" && cls.hasBuildScripts) {
        this.options.freshUiBuilder?.();
      }
      const covered = await covering;
      this.mark("cover");
      phase = "swapping";
      const swap = async () => {
        const outcome = (await this.options.applyRendererChanges(paths)) ?? { mode: "none" as const };
        if (outcome.mode === "failed") {
          // Not rolled back again by the catch below: takeBack restores and verifies itself.
          phase = "taking-back";
          await this.takeBack(cwd, from, to, paths, outcome);
          phase = "taken-back";
        }
        return outcome;
      };
      const outcome = await (covered ? covered.reveal(swap) : swap());
      this.mark("reveal");
      if (outcome.mode === "failed") {
        throw new RendererRejected(
          "This change stopped Stella from showing, so it was taken back.",
          outcome.error,
        );
      }
      phase = "kept";
      await this.journalPhase(cwd, "kept");
      this.options.log("app-source.applied", {
        files: paths.length,
        renderer: outcome.mode,
        ...(outcome.mode === "reload" && outcome.reason ? { reason: outcome.reason } : {}),
      });
      await this.recordApplied(cwd, from, to, meta?.applied, restartsRuntime(paths) ? "runtime" : "in-place");
      if (restartsRuntime(paths)) {
        const runtimePaths = paths.filter((file) => runtimeChange(file));
        const applying = this.options.applyRuntimeChanges?.(runtimePaths);
        if (applying) {
          void Promise.resolve(applying)
            .then((result) => {
              this.options.log("app-source.runtime-applied", {
                mode: result?.mode ?? "restart",
                ...(result?.reason ? { reason: result.reason } : {}),
              });
              // Swapped into the running runtime: it runs the change now, with no restart to wait for.
              if (result?.mode === "swap" && this.options.stellaDataDir) {
                void markStellaUpdateRuntime(this.options.stellaDataDir, to, "running").catch(() => undefined);
              }
            })
            .catch((error: unknown) => {
              this.options.log("app-source.runtime-apply-failed", { message: errorMessage(error) });
              this.options.requestRuntimeRestart();
            });
        } else {
          this.options.requestRuntimeRestart();
        }
      }
      if (outcome.mode === "swap" && outcome.swaps >= SWAPS_BEFORE_RELOAD) this.reloadWhenAway();
      await settled();
    } catch (error) {
      this.options.log("app-source.apply-stopped", { phase, message: errorMessage(error) });
      if (phase === "moved" || phase === "installing" || phase === "swapping") {
        await this.rollBack(cwd, from, to, phase, paths, installedDeps);
      }
      if (phase !== "relaunching") {
        await (await holding)?.release();
        await (await covering)?.cancel();
      }
      throw error;
    } finally {
      if (pausesWatcher && phase !== "relaunching") hostSwapHooks.uiBridge?.setWatcherPaused?.(false);
    }
  }

  /**
   * Records a kept change for the orchestrator (`applied-updates.ts`): what went in, from where, and how. Never fails
   * the apply: a record that can't be read or written is logged and left out.
   */
  private async recordApplied(cwd: string, from: string, to: string, facts: AppliedFacts | undefined, took: StellaUpdateTook) {
    const record = await this.describeApplied(cwd, from, to, facts, took);
    if (record) await this.writeApplied(record);
  }

  private async writeApplied(record: StellaUpdateRecord) {
    const dataDir = this.options.stellaDataDir;
    if (!dataDir) return;
    try {
      await recordStellaUpdate(dataDir, record);
      this.options.log("app-source.update-recorded", { kind: record.kind, to: record.to.slice(0, 12), took: record.took ?? "" });
    } catch (error) {
      this.options.log("app-source.update-record-failed", { to: record.to.slice(0, 12), message: errorMessage(error) });
    }
  }

  /** What a kept change brings, as the orchestrator is told it; null when nothing is recorded here. */
  private async describeApplied(
    cwd: string,
    from: string,
    to: string,
    facts: AppliedFacts | undefined,
    took: StellaUpdateTook,
  ): Promise<StellaUpdateRecord | null> {
    if (!this.options.stellaDataDir || !facts) return null;
    try {
      const subjects = async (range: string[]) =>
        (await gitRaw(cwd, ["log", "--no-merges", "-n5", "--format=%s", ...range, "--"])).stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
      const releaseOf = async (version: string) => {
        const trailer = (
          await gitRaw(cwd, ["log", "-1", "--format=%(trailers:key=Stella-Release,valueonly,separator=%x2C)", version, "--"])
        ).stdout.trim();
        const release = Number.parseInt(trailer, 10);
        return Number.isSafeInteger(release) && release > 0 ? release : undefined;
      };
      const base = { from, to, took, ...(facts.automatic ? { automatic: true as const } : {}) };
      let record: StellaUpdateRecord;
      const draft = facts.source === "draft" ? facts.draft : undefined;
      const updateVersion =
        facts.version ??
        (draft && isUpdateDraft(draft)
          ? (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${draft.slice("update-".length)}^{commit}`])).stdout.trim() ||
            undefined
          : undefined);
      if (facts.source === "undo") {
        const undone = facts.undone ? (await gitRaw(cwd, ["log", "-1", "--format=%s", facts.undone, "--"])).stdout.trim() : "";
        record = { ...base, kind: "undo", ...(undone ? { subjects: [undone] } : {}) };
      } else if (facts.change || (draft && isRemoteMergeDraft(draft))) {
        record = {
          ...base,
          kind: "change",
          ...(facts.change?.device ? { device: friendlyDeviceName(facts.change.device) } : {}),
          ...(facts.change?.summary ? { subjects: [facts.change.summary] } : {}),
        };
      } else if (facts.source === "upstream" || (draft && isUpdateDraft(draft))) {
        const release = updateVersion ? await releaseOf(updateVersion) : undefined;
        record = { ...base, kind: "version", ...(updateVersion ? { version: updateVersion } : {}), ...(release ? { release } : {}) };
      } else {
        record = { ...base, kind: "draft", ...(draft ? { draft } : {}), subjects: await subjects([`${from}..${to}`]) };
      }
      return record;
    } catch (error) {
      this.options.log("app-source.update-record-failed", { to: to.slice(0, 12), message: errorMessage(error) });
      return null;
    }
  }

  /** At start: a checkout moved outside an update here (the launcher going back from a version, say) is recorded too. */
  private async noteRunning(cwd: string) {
    const dataDir = this.options.stellaDataDir;
    if (!dataDir) return;
    try {
      const [head, wentBackFrom] = await Promise.all([
        git(cwd, ["rev-parse", "HEAD"]),
        gitRaw(cwd, ["rev-parse", "--verify", "--quiet", "refs/stella/returned-from^{commit}"]).then((result) => result.stdout.trim() || null),
      ]);
      await noteRunningHead(dataDir, head, wentBackFrom);
    } catch (error) {
      this.options.log("app-source.update-record-failed", { at: "start", message: errorMessage(error) });
    }
  }

  /**
   * Single-coordinator commit called by the Kernel ONLY after BOTH Gen N+1 health check
   * and UI swap have accepted. Retires draft/journal/receipt ONCE, then activates background polling.
   */
  async commitAfterHandover(spec: ApplySettleSpec | null): Promise<void> {
    // Actions stay refused (`handoverPending`) until the move is settled on disk: one let in earlier would find the
    // journal still "moved", take the accepted move for an unfinished one and put it back.
    try {
      if (spec) await this.finishHotSwappedApply(spec);
    } catch {
      // Logged by finishHotSwappedApply. The move stays kept (`acceptedMove`); the next action or the safety poll
      // writes what is still owed.
    } finally {
      this.handoverPending = false;
    }
    this.start({ skipLaunchSettle: true });
    void this.refresh();
  }

  /**
   * Single-coordinator rollback hook called by the Kernel on the recovered generation after
   * a failed Gen N+1 start, health check, or UI swap. Records rejection on the live runner,
   * signs the restored HEAD, and re-enables background polling without retiring the draft.
   */
  async commitRollbackAfterHandover(spec: ApplySettleSpec | null, reason: string): Promise<void> {
    this.handoverPending = false;
    const cwd = this.options.stellaAppDir;
    this.options.log("app-source.host-swap-taken-back", {
      from: spec?.from.slice(0, 12) ?? "unknown",
      to: spec?.to.slice(0, 12) ?? "unknown",
      reason: reason.slice(0, 400),
    });
    await this.refuseTakenBackAuto(cwd, spec).catch((error: unknown) =>
      this.options.log("app-source.rollback-auto-failed", { message: errorMessage(error) }),
    );
    await Promise.resolve(this.options.afterApply?.(cwd)).catch((error: unknown) =>
      this.options.log("app-source.rollback-sign-failed", { message: errorMessage(error) }),
    );
    if (spec?.receipt?.draftTip) {
      await this.rememberRejection(
        cwd,
        spec.receipt.draftTip,
        "This change stopped Stella from running, so it was taken back.",
      ).catch((error: unknown) =>
        this.options.log("app-source.rollback-rejection-failed", { message: errorMessage(error) }),
      );
      if (spec.receipt.draft) {
        await this.tellItsTask(cwd, spec.receipt.draft, spec.receipt.draftTip, reason).catch((error: unknown) =>
          this.options.log("app-source.rollback-notify-failed", { message: errorMessage(error) }),
        );
      }
    }
    this.start({ skipLaunchSettle: true });
    void this.refresh();
  }

  /**
   * What the Kernel took back stopped Stella from running: the automatic versions it brought are refused for good here
   * (Update still offers them), never tried again by themselves. One write retires them all, the try's own version and
   * every automatic wanted entry the taken-back commit holds (a merge's draft names no version), so nothing left saved
   * takes the same broken update again. Entries asked for by a person, or newer than it, stay.
   */
  private async refuseTakenBackAuto(cwd: string, spec: ApplySettleSpec | null) {
    if (!spec) return;
    const named = spec.wanted as Partial<Wanted> | undefined;
    const versions = new Set<string>();
    if (named?.kind === "version" && named.auto && typeof named.version === "string") versions.add(named.version);
    for (const entry of (await this.loadIntent()).wanted) {
      if (entry.kind !== "version" || !entry.auto || versions.has(entry.version)) continue;
      if (await isAncestor(cwd, entry.version, spec.to)) versions.add(entry.version);
    }
    if (versions.size === 0) return;
    const saved = await this.saveIntent((intent) => {
      intent.wanted = intent.wanted.filter(
        (entry) => !(entry.kind === "version" && entry.auto && versions.has(entry.version)),
      );
      intent.autoDone = [...intent.autoDone.filter((done) => !versions.has(done)), ...versions];
      if (intent.autoTaking && versions.has(intent.autoTaking)) intent.autoTaking = null;
      if (intent.autoCutShort && versions.has(intent.autoCutShort.version)) intent.autoCutShort = null;
    });
    this.options.log("app-source.auto-update-refused", {
      versions: [...versions].map((version) => version.slice(0, 12)).join(","),
      saved,
    });
    for (const version of versions) this.options.onUpdateFailed?.(version, "taken_back");
  }

  /** Called on Gen N+1 immediately after `swapHostMain` succeeds to settle journal, receipt, runtime & fork. */
  async finishHotSwappedApply(spec: ApplySettleSpec): Promise<void> {
    const cwd = this.options.stellaAppDir;
    this.acceptedMove = { from: spec.from, to: spec.to };
    if (spec.applied) await this.writeApplied(spec.applied as StellaUpdateRecord);
    try {
      // A failed kept-write doesn't stop the rest (arrival, runtime restart, fork): the move is accepted either way
      // (`acceptedMove`), and the next settle writes it again.
      await this.journalPhase(cwd, "kept").catch((error: unknown) =>
        this.options.log("app-source.kept-write-failed", { to: spec.to.slice(0, 12), message: errorMessage(error) }),
      );
      // Accepted on the packages the apply installed: none are owed.
      if (spec.hasDepChanges) await this.dischargeDeps(cwd, "kept");
      const written = await this.settleReceipt(cwd, spec.from, spec.to, spec.receipt);
      if (spec.receipt?.draft) {
        await this.shareTaskMerge(spec.receipt.draft, spec.to).catch((error: unknown) =>
          this.options.log("app-source.settle-failed", { message: errorMessage(error) }),
        );
        if (isUpdateDraft(spec.receipt.draft)) {
          await this.noteVersionIn(cwd, spec.to).catch((error: unknown) =>
            this.options.log("app-source.settle-failed", { message: errorMessage(error) }),
          );
        }
      }
      if (spec.wanted) {
        await this.noteArrived(spec.wanted as Wanted, spec.to).catch((error: unknown) =>
          this.options.log("app-source.settle-failed", { message: errorMessage(error) }),
        );
      }
      if (spec.undo) {
        const { sha, revert, seenArrived } = spec.undo;
        const change = await this.changeOf(cwd, sha);
        if (change) await this.writeChange(cwd, revert, change.agentId, !change.undone);
        await this.saveIntent((intent) => {
          const arrived = intent.arrived;
          if (
            !arrived ||
            !seenArrived ||
            arrived.at !== seenArrived.at ||
            arrived.sha !== seenArrived.sha ||
            arrived.revert !== seenArrived.revert
          ) {
            return;
          }
          if (arrived.sha === sha && arrived.revert === undefined) arrived.revert = revert;
          else if (arrived.revert === sha) {
            arrived.sha = revert;
            delete arrived.revert;
          }
        });
      }
      if (written) await this.endApply(cwd);
      if (spec.receipt?.draftTip) {
        await this.forgetRejection(cwd, spec.receipt.draftTip).catch(() => undefined);
      }
      this.options.log("app-source.applied", {
        files: spec.paths.length,
        mode: "host-swap",
        deps: spec.hasDepChanges,
        ui: spec.hasUiChanges,
      });
      if (spec.hasRuntimeChanges || spec.hasDepChanges) {
        const runtimePaths = spec.paths.filter((file) => runtimeChange(file));
        const applying =
          !spec.hasDepChanges && runtimePaths.length > 0
            ? this.options.applyRuntimeChanges?.(runtimePaths)
            : undefined;
        if (applying) {
          void Promise.resolve(applying)
            .then((result) => {
              this.options.log("app-source.runtime-applied", {
                mode: result?.mode ?? "restart",
                ...(result?.reason ? { reason: result.reason } : {}),
              });
              // Swapped into the running runtime: it runs the change now, with no restart to wait for.
              if (result?.mode === "swap" && this.options.stellaDataDir) {
                void markStellaUpdateRuntime(this.options.stellaDataDir, spec.to, "running").catch(() => undefined);
              }
            })
            .catch((error: unknown) => {
              this.options.log("app-source.runtime-apply-failed", { message: errorMessage(error) });
              this.options.requestRuntimeRestart();
            });
        } else {
          this.options.requestRuntimeRestart();
        }
      }
      this.pushToFork();
      void this.refresh();
    } catch (error) {
      this.options.log("app-source.hot-swap-settle-failed", { message: errorMessage(error) });
      throw error;
    }
  }

  /**
   * Undoes an apply that stopped before it was kept: the checkout goes back to `from`,
   * the packages `from` needs go back in if an install ran, and a renderer the swap
   * may have half-changed is reloaded from `from`.
   */
  private async rollBack(
    cwd: string,
    from: string,
    to: string,
    phase: "moved" | "installing" | "swapping",
    paths: string[],
    installedDeps = false,
  ) {
    const deps = phase === "installing" || installedDeps;
    const why = `apply stopped while ${phase}`;
    await this.logRestore("restore", cwd, from, to, why);
    // In the contract's order (checkout-move.ts): taken back and packages owed before git moves, the journal last.
    const taken = await this.takeBackMove(cwd, from, to, why, deps).catch(
      (error: unknown) => ({ ok: false, stage: "git", reason: errorMessage(error) }) as const,
    );
    const left = taken.ok || taken.stage !== "git" ? null : taken.reason;
    const reinstalled = deps && !left ? taken.ok : undefined;
    let renderer: string | undefined;
    if (phase === "swapping") {
      renderer = await Promise.resolve()
        .then(() => this.options.applyRendererChanges(paths, { reload: true }))
        .then((outcome) => outcome?.mode ?? "none", errorMessage);
    }
    this.options.log("app-source.apply-rolled-back", {
      to: to.slice(0, 12),
      phase,
      restored: !left,
      ...(left ? { message: left } : {}),
      ...(reinstalled === undefined ? {} : { reinstalled }),
      ...(renderer ? { renderer } : {}),
    });
  }

  /**
   * Puts HEAD, the index and every path that differs between `from` and `to` back to
   * `from`, whatever a later step left in them (a bun install rewriting a tracked file,
   * a half-checked-out tree). Paths the change didn't touch keep what they have.
   * Returns null once the checkout matches `from` again, or what is still off.
   */
  private async restoreCheckout(cwd: string, from: string, to: string, why: string): Promise<string | null> {
    this.assertLive(`put the checkout back to ${from.slice(0, 12)} (${why})`);
    await this.logRestore("restore", cwd, from, to, why);
    return checkoutMove.restoreCheckout(this.gitIn(cwd), from, to);
  }

  /** git in this checkout, for checkout-move.ts. */
  private gitIn(cwd: string): CheckoutGit {
    return (args, options) => gitRaw(cwd, args, options);
  }

  /**
   * checkout-move.ts takeBackMove, live-checked at every step; `install` when the apply installed packages. What it
   * wrote is read again here afterwards (journal, packages owed), so this generation's view follows the disk.
   */
  private async takeBackMove(cwd: string, from: string, to: string, why: string, install: boolean) {
    try {
      return await checkoutMove.takeBackMove({
        git: this.gitIn(cwd),
        from,
        to,
        why,
        ...(install ? { install: () => this.install(cwd) } : {}),
        live: (what) => this.assertLive(what),
        log: (event, fields) => this.options.log(`app-source.${event}`, fields),
      });
    } finally {
      this.applyJournal = undefined;
      this.depsOwed = undefined;
      this.applyGen += 1;
      if (!this.disposed) {
        await this.readApplyJournal(cwd).catch(() => undefined);
        await this.readDepsRepair(cwd).catch(() => undefined);
      }
    }
  }

  /**
   * Every path that moves HEAD back says why, before git runs: a version going away with no reason in the log is how
   * #74's revert hid (2026-12-03).
   */
  private async logRestore(kind: "restore" | "torn-move", cwd: string, from: string, to: string, why: string) {
    const head = await gitRaw(cwd, ["rev-parse", "HEAD"]).then(
      (result) => (result.code === 0 ? result.stdout.trim().slice(0, 12) : "unknown"),
      () => "unknown",
    );
    this.options.log("app-source.checkout-restore", {
      kind,
      from: from.slice(0, 12),
      to: to.slice(0, 12),
      head,
      why,
    });
  }

  private async takeBack(
    cwd: string,
    from: string,
    to: string,
    paths: string[],
    failure: Extract<RendererApplyOutcome, { mode: "failed" }>,
  ) {
    // Taken back only once the checkout is `from` again: a failed restore (a ref lock held for a
    // moment, say) is tried again a few times, and if it still doesn't hold, nothing is signed and
    // the caller hears that the change is still there rather than that it was taken back.
    const why = `the window refused it: ${failure.error}`;
    await this.logRestore("restore", cwd, from, to, why);
    const taken = await this.takeBackMove(cwd, from, to, why, false).catch(
      (error: unknown) => ({ ok: false, reason: errorMessage(error) }) as const,
    );
    if (!taken.ok) {
      const left = taken.reason;
      this.options.log("app-source.take-back-incomplete", {
        from: from.slice(0, 12),
        to: to.slice(0, 12),
        error: failure.error,
        message: left,
      });
      throw new TakeBackIncomplete(from, to, left);
    }
    await this.options.afterApply?.(cwd);
    let restored = (await this.options.applyRendererChanges(paths, { reload: failure.reloaded })) ?? {
      mode: "none" as const,
    };
    if (restored.mode === "failed" && !restored.reloaded) {
      restored = (await this.options.applyRendererChanges(paths, { reload: true })) ?? restored;
    }
    this.options.log("app-source.renderer-rejected", {
      to: to.slice(0, 12),
      error: failure.error,
      reloaded: failure.reloaded,
      restored: restored.mode,
    });
  }

  private async tellItsTask(cwd: string, name: string, tip: string, detail: string) {
    if (isStellaDraft(name) || this.toldTasks.has(tip)) return;
    this.toldTasks.add(tip);
    const file = path.join(await this.commonDir(cwd), REJECTED_DIR, tip);
    const kept = await fs.readFile(file, "utf8").catch(() => null);
    if (kept?.includes("\ntold")) return;
    if (kept !== null) await fs.appendFile(file, "told\n").catch(() => undefined);
    const agentId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, name);
    const told = agentId
      ? await this.options
          .tellAgent?.(agentId, `draft-rejected:${tip}`, rejectedDraftNote(name, detail))
          .catch(() => false)
      : false;
    this.options.log("app-source.rejection-sent", { draft: name, told: told === true });
  }

  private reloadWhenAway() {
    if (this.reloadTimer || this.disposed) return;
    // A reload is judged as an update that reloads Stella: no Stella window in front, or one left alone (nobody at the
    // computer), and never during a recording, live session, open dialog or reply.
    const away = async () => !this.busy && (await this.judgeMoment(true).catch(() => null))?.moment != null;
    let judging = false;
    const timer = setInterval(async () => {
      if (this.busy || judging) return;
      judging = true;
      const now = await away().finally(() => (judging = false));
      if (!now || this.disposed || this.reloadTimer !== timer) return;
      clearInterval(timer);
      this.reloadTimer = null;
      this.queue = this.queue.then(async () => {
        if (this.disposed) return;
        // Judged again once its turn in the queue comes: someone may be back. Then it waits for the next moment.
        if (!(await away())) {
          this.reloadWhenAway();
          return;
        }
        const covered = (await this.options.coverRenderer?.()) ?? null;
        const reload = async () => {
          const outcome = await this.options.applyRendererChanges([], { reload: true });
          this.options.log("app-source.renderer-refreshed", { outcome: outcome?.mode ?? "none" });
        };
        await (covered ? covered.reveal(reload) : reload()).catch((error: unknown) =>
          this.options.log("app-source.renderer-refresh-failed", { message: errorMessage(error) }),
        );
      });
    }, RELOAD_WHEN_AWAY_POLL_MS);
    timer.unref?.();
    this.reloadTimer = timer;
  }

  /** Every automatic try that may be due, in the order they go (see `auto`). */
  private autoCandidates(): AutoCandidate[] {
    const state = this.state;
    if (state.busy || state.merging) return [];
    return [this.draftCandidate(state), this.wantedCandidate(state), this.versionCandidate(), this.accountCandidate()].filter(
      (candidate): candidate is AutoCandidate => candidate !== null,
    );
  }

  /**
   * The one quiet-moment gate of automatic tries. `restart` null: anything that goes in without restarting or
   * reloading, after a short quiet moment; otherwise the automatic-update rule (`quietMoment`). No moment: `key` is
   * looked at again shortly, nothing counted.
   */
  private async autoMoment(key: string, restart: boolean | null, what: string): Promise<Moment | null> {
    if (restart === null) {
      const quiet = this.busy ? 0 : ((await this.options.userQuietFor?.()) ?? Infinity);
      if (quiet >= AUTO_APPLY_QUIET_MS) return "quiet";
      this.auto.wait(key, AUTO_APPLY_RETRY_MS);
      return null;
    }
    const moment = await this.quietMoment(restart, what);
    if (!moment) this.auto.wait(key, AUTO_UPDATE_POLL_MS);
    return moment;
  }

  /** An interface-only draft goes in by itself at a quiet moment. */
  private draftCandidate(state: AppSourceState): AutoCandidate | null {
    const offered = (entry: AppSourceWaiting): entry is AppSourceDraftOffer =>
      entry.kind === "draft" &&
      entry.interfaceOnly &&
      !entry.stale &&
      !entry.adding &&
      !entry.problem &&
      !entry.userApplies;
    const offer = state.waiting.find((entry) => offered(entry) && !this.auto.isDone(`draft:${entry.sha}`));
    if (!offer || !offered(offer)) return null;
    const key = `draft:${offer.sha}`;
    return {
      key,
      run: async () => {
        if (!this.state.waiting.some((entry) => offered(entry) && entry.sha === offer.sha) || this.state.merging) return;
        if (!(await this.autoMoment(key, null, key))) return;
        // The draft as it was judged (its tip then), at a moment judged again right before it goes in.
        const name = offer.name;
        const result = await this.exclusive((cwd) =>
          this.takeDraft(
            cwd,
            name,
            isUpdateDraft(name) ? (to) => this.noteVersionIn(cwd, to) : undefined,
            offer.sha,
            "quiet",
          ),
        );
        this.options.log("app-source.auto-applied", {
          draft: offer.name,
          ok: result.ok,
          ...(result.ok ? {} : { error: result.error }),
        });
        if (!result.ok && RETRYABLE.has(result.reason ?? "unexpected")) {
          const { failures, inMs } = this.auto.retry(key);
          this.options.log("app-source.auto-apply-retry", { draft: offer.name, failures, inMs });
        } else {
          this.auto.finish(key);
        }
      },
    };
  }

  /**
   * Moves the checkout from `from` to `to`, saved in the apply journal first. Git can fail after it has written the
   * index and files but before it moves the branch (another process holding the ref's lock for a moment): the
   * checkout is then put back to `from` at once (paths with edits of their own are left alone), or by the next
   * action or launch if it can't be yet. Either way the try fails as temporary and is tried again.
   */
  private async moveHead(
    cwd: string,
    from: string,
    to: string,
    receipt?: Receipt,
    changedPaths?: string[],
    stillWanted?: () => boolean,
  ) {
    this.refuseInCheckout();
    this.assertLive(`move the checkout to ${to.slice(0, 12)}`);
    const dirty = await checkoutMove.dirtyPaths(this.gitIn(cwd), from, to, changedPaths);
    // `to` signed first: once the branch is there it is a signed version, and the journal below only ever names a move
    // between two signed versions, which the launcher can settle before Stella starts again.
    await this.options.beforeMove?.(cwd, to);
    await this.beginApply(cwd, {
      from,
      to,
      phase: "moving",
      dirty: [...dirty],
      at: Date.now(),
      ...(receipt ? { receipt } : {}),
    });
    // The last point before git moves anything (an automatic try whose switch went off during the waits above): its
    // journal goes again, nothing having moved.
    if (stillWanted && !stillWanted()) {
      await this.endApply(cwd);
      this.options.log("app-source.auto-update-stopped", { to: to.slice(0, 12), at: "git" });
      throw new AutomaticOff();
    }
    const moved = await gitRaw(cwd, ["merge", "--ff-only", to]);
    if (moved.code !== 0) {
      const message = moved.stderr.trim() || moved.stdout.trim() || "git merge failed";
      const left = await this.putBackMove(cwd, from, to, dirty, "git merge --ff-only failed");
      this.options.log("app-source.move-failed", {
        to: to.slice(0, 12),
        message: message.slice(-400),
        restored: !left,
        ...(left ? { left } : {}),
      });
      throw new Error(message);
    }
    await this.journalPhase(cwd, "moved");
    this.mark("merge");
    try {
      await this.options.afterApply?.(cwd);
    } catch (error) {
      const why = `signing it failed: ${errorMessage(error)}`;
      await this.logRestore("restore", cwd, from, to, why);
      const taken = await this.takeBackMove(cwd, from, to, why, false).catch(
        (failure: unknown) => ({ ok: false, reason: errorMessage(failure) }) as const,
      );
      const left = taken.ok ? null : taken.reason;
      this.options.log("app-source.apply-rolled-back", {
        to: to.slice(0, 12),
        phase: "sign",
        restored: !left,
        ...(left ? { message: left } : {}),
      });
      throw error;
    }
  }

  /**
   * Puts a move that git didn't finish back to `from`: HEAD, the index and the files of every path the change touches,
   * except paths that had edits of their own before (`dirty`, never touched by git) and files whose content is neither
   * `from`'s nor `to`'s (someone else's edit: kept, only its index entry goes back). Clears the journal once the
   * checkout is `from` again; returns what is still off otherwise.
   */
  private async putBackMove(cwd: string, from: string, to: string, dirty: Set<string>, why: string, tries = 3) {
    let left: string | null = null;
    for (let attempt = 0; attempt < tries; attempt++) {
      if (attempt > 0) await delay(250 * attempt);
      left = await this.restoreTornMove(cwd, from, to, dirty, why).catch(errorMessage);
      if (!left) break;
    }
    if (!left) await this.endApply(cwd);
    return left;
  }

  private async restoreTornMove(
    cwd: string,
    from: string,
    to: string,
    dirty: Set<string>,
    why: string,
  ): Promise<string | null> {
    this.assertLive(`put a torn move back to ${from.slice(0, 12)} (${why})`);
    await this.logRestore("torn-move", cwd, from, to, why);
    const { left, kept } = await checkoutMove.restoreTornMove(this.gitIn(cwd), cwd, from, to, dirty);
    if (kept.length > 0) this.options.log("app-source.move-kept-edits", { files: kept.slice(0, 10), count: kept.length });
    return left;
  }

  private async readApplyJournal(cwd: string): Promise<ApplyJournal | null> {
    if (this.applyJournal !== undefined) return this.applyJournal;
    const unreadable = (error: unknown) =>
      this.options.log("app-source.apply-journal-unreadable", { message: errorMessage(error) });
    try {
      this.applyJournal = await checkoutMove.readApplyJournal(await this.commonDir(cwd), validReceipt, unreadable);
    } catch (error) {
      // Unknown is not absent: a journal that couldn't be read may name a move, and taking it for none would let it
      // be settled wrong (or a kept-write skipped). Nothing is cached; whoever asked fails for now and asks again.
      unreadable(error);
      throw new PlainFailure("in-progress", `The last change's record couldn't be read: ${errorMessage(error)}`);
    }
    return this.applyJournal;
  }

  private async writeApplyJournal(cwd: string, journal: ApplyJournal | null) {
    this.assertLive("write the apply journal");
    const commonDir = await this.commonDir(cwd);
    this.applyGen += 1;
    this.applyJournal = journal;
    await checkoutMove.writeApplyJournal(commonDir, journal);
  }

  /** Saved before git moves anything: if it can't be saved, nothing moves. */
  private async beginApply(cwd: string, journal: ApplyJournal) {
    // A new apply is judged on its own journal from here on, even one between the same two versions.
    this.acceptedMove = null;
    await this.writeApplyJournal(cwd, journal);
  }

  private async journalPhase(cwd: string, phase: ApplyJournal["phase"]) {
    const journal = await this.readApplyJournal(cwd);
    if (journal && journal.phase !== phase) await this.writeApplyJournal(cwd, { ...journal, phase });
  }

  /** The move was kept or put back: its journal goes (a failure to delete it is logged; it is settled again later). */
  private async endApply(cwd: string) {
    const journal = await this.readApplyJournal(cwd).catch((error: unknown) => {
      this.options.log("app-source.apply-journal-failed", { message: errorMessage(error) });
      return undefined;
    });
    // Unknown: left for the next settle, which reads it again.
    if (journal === null || journal === undefined) return;
    await this.writeApplyJournal(cwd, null).catch((error: unknown) =>
      this.options.log("app-source.apply-journal-failed", { message: errorMessage(error) }),
    );
  }

  private readonly ownGitDirs = new Map<string, string>();

  /**
   * This checkout's own git dir, not the common one: node_modules belongs to one worktree, and a linked worktree
   * (another installed Stella, a draft) must never install for, or clear, another's packages.
   */
  private async ownGitDir(cwd: string) {
    let dir = this.ownGitDirs.get(cwd);
    if (!dir) {
      dir = await checkoutMove.ownGitDir(this.gitIn(cwd));
      this.ownGitDirs.set(cwd, dir);
    }
    return dir;
  }

  /** The repair owed, from disk (the Kernel writes it too); unknown (unreadable) throws, and callers take it as owed. */
  private async readDepsRepair(cwd: string): Promise<DepsRepair | null> {
    try {
      const owed = await checkoutMove.readDepsRepair(await this.ownGitDir(cwd));
      this.depsOwed = owed !== null;
      return owed;
    } catch (error) {
      this.depsOwed = true;
      throw error;
    }
  }

  private async depsRepairOwed(cwd: string) {
    return (await this.readDepsRepair(cwd)) !== null;
  }

  /**
   * Durable before packages or git change: from here until the move is kept on its packages or an install at HEAD
   * succeeds, packages are owed. Throws if it can't be saved.
   */
  private async armDeps(cwd: string, repair: Omit<DepsRepair, "at">) {
    this.assertLive("record the packages an apply may leave owed");
    await checkoutMove.oweDeps(await this.ownGitDir(cwd), repair);
    this.depsOwed = true;
    this.applyGen += 1;
  }

  /** The move was kept on the packages it installed: nothing is owed. A failure leaves an install for the next settle. */
  private async dischargeDeps(cwd: string, why: string) {
    try {
      await checkoutMove.clearDeps(await this.ownGitDir(cwd));
      this.depsOwed = false;
      this.applyGen += 1;
    } catch (error) {
      this.options.log("app-source.deps-repair-clear-failed", { why, message: errorMessage(error) });
    }
  }

  /** Installs HEAD's packages if they are owed; true once none are owed (checkout-move.ts repairDeps). */
  private async repairDeps(cwd: string, why: string): Promise<boolean> {
    const startedAt = Date.now();
    const result = await checkoutMove
      .repairDeps(this.gitIn(cwd), await this.ownGitDir(cwd), () => {
        this.assertLive(`install the packages a put-back owes (${why})`);
        return this.install(cwd);
      })
      .catch((error: unknown): checkoutMove.DepsRepairResult => ({ ok: false, reason: errorMessage(error) }));
    this.depsOwed = !result.ok;
    if (result.ok && result.installed) {
      this.applyGen += 1;
      this.options.log("app-source.deps-repaired", {
        head: result.head?.slice(0, 12),
        owedFor: result.owed?.why.slice(0, 200),
        why,
        ms: Date.now() - startedAt,
      });
    } else if (!result.ok) {
      this.options.log("app-source.deps-repair-failed", {
        ...(result.head ? { head: result.head.slice(0, 12) } : {}),
        ...(result.owed ? { owedFor: result.owed.why.slice(0, 200) } : {}),
        why,
        message: result.reason,
      });
    }
    return result.ok;
  }

  /**
   * Settles an apply that was left unfinished: a torn or unfinished move, or one whose take-back didn't finish, goes
   * back to `from`. At launch, a move that went in and that Stella was started on (it was being kept, or relaunched
   * before the journal went) is kept: this launch is running it, and the launcher handles one that can't start.
   * True once nothing is left to settle.
   */
  private async settleApply(cwd: string, launch: boolean) {
    this.assertLive("settle an unfinished apply");
    // Read from disk, never from memory: another generation (the one a host swap started) or the Kernel may have kept,
    // settled or taken back the move since this service last wrote it.
    this.applyJournal = undefined;
    const journal = await this.readApplyJournal(cwd);
    // Packages still owed (armed before the apply installed any) are installed at HEAD before this counts as settled,
    // whichever way the move went: Kernel rollbacks and launchers leave no journal behind for them.
    if (!journal) return this.repairDeps(cwd, launch ? "launch" : "settle");
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const { from, to, phase } = journal;
    const accepted = this.acceptedMove?.from === from && this.acceptedMove.to === to && head === to;
    if (phase === "kept" || (head === to && (launch || accepted) && phase !== "taking-back")) {
      // Kept (or started on at launch): it stays. Only its receipt may be owed, written again here; the journal goes
      // once it is. Until then nothing else moves the checkout (a new apply would replace this journal): the next
      // action, launch or safety poll writes it again.
      const written = head === to ? await this.settleReceipt(cwd, from, to, journal.receipt) : true;
      if (written) await this.endApply(cwd);
      this.options.log("app-source.apply-settled", {
        from: from.slice(0, 12),
        to: to.slice(0, 12),
        head: head.slice(0, 12),
        phase,
        launch,
        settled: written,
        ...(journal.receipt ? { receipt: written } : {}),
      });
      return written && (await this.repairDeps(cwd, launch ? "launch" : "settle"));
    }
    let left: string | null;
    if (head === from) {
      // Torn (git wrote files but not the branch) or partly put back: the rest goes back too.
      left = await this.putBackMove(cwd, from, to, new Set(journal.dirty), `unfinished apply (${phase}), HEAD still the old version`, 1);
    } else if (head === to) {
      left = await this.restoreCheckout(
        cwd,
        from,
        to,
        `unfinished apply (${phase}) found ${launch ? "at launch" : "before an action"}`,
      ).catch(errorMessage);
      if (!left) {
        await this.endApply(cwd);
        const paths = (await git(cwd, ["diff", "--name-only", from, to])).split("\n").filter(Boolean);
        // The window may still show what was taken back: it is loaded again from `from`.
        if (!launch && paths.length > 0) {
          await Promise.resolve()
            .then(() => this.options.applyRendererChanges(paths, { reload: true }))
            .catch((error: unknown) =>
              this.options.log("app-source.renderer-refresh-failed", { message: errorMessage(error) }),
            );
        }
      }
    } else {
      // HEAD went somewhere else since (the launcher went back from a version, say): nothing of this move to settle.
      left = null;
      await this.endApply(cwd);
    }
    this.options.log("app-source.apply-settled", {
      from: from.slice(0, 12),
      to: to.slice(0, 12),
      head: head.slice(0, 12),
      phase,
      launch,
      settled: !left,
      ...(left ? { left } : {}),
    });
    return !left && (await this.repairDeps(cwd, launch ? "launch" : "settle"));
  }

  /**
   * Whether an automatic try's moment still holds, judged as it was chosen but ignoring that this action itself is
   * running: never during a recording or reply; any time no Stella window is in front; otherwise only after a quiet
   * moment, and (for the update rule) only for a change that neither restarts nor reloads Stella.
   */
  private async activeHostActivityReason(): Promise<string | null> {
    if (this.options.recordingOpen?.()) return "A recording is currently active.";
    if (this.options.voiceActive?.()) return "A live voice or media session is currently active.";
    if (this.options.dictationActive?.()) return "Dictation is currently active.";
    if (this.options.pendingDialogs?.()) return "A dialog is waiting for a response.";
    if (await this.options.meetingCaptureActive?.().catch(() => false)) {
      return "Meeting capture is currently recording or paused.";
    }
    return null;
  }

  private async isHostActivityBusy(): Promise<boolean> {
    return (await this.activeHostActivityReason()) !== null;
  }

  /** Null while the moment holds; otherwise why it passed. */
  private async momentPassed(recheck: Recheck, disruptive: boolean): Promise<string | null> {
    const activity = await this.activeHostActivityReason();
    if (activity) return activity;
    if (recheck === "moment" && (await this.options.replying?.().catch(() => true))) return "A reply is arriving.";
    if (!this.stellaInFront()) return null;
    if (recheck === "moment" && disruptive) {
      const alone = await this.leftAlone();
      return alone.alone ? null : alone.detail;
    }
    const quiet = (await this.options.userQuietFor?.().catch(() => 0)) ?? Infinity;
    return quiet >= AUTO_APPLY_QUIET_MS ? null : `Input to Stella ${Math.round(quiet)} ms ago.`;
  }

  /**
   * HEAD as it may be published: an accepted commit. Null while an apply is in flight or left unfinished (its commit
   * may still be refused and taken back), or if one started or ended while HEAD was read.
   */
  private async acceptedHead(cwd: string) {
    const gen = this.applyGen;
    if ((await this.readApplyJournal(cwd).catch(() => "unknown" as const)) !== null) return null;
    // Packages still owed: HEAD isn't what this computer can run yet.
    if (await this.depsRepairOwed(cwd).catch(() => true)) return null;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    if (gen !== this.applyGen || this.applyJournal) return null;
    return head;
  }

  private async tidyPackages() {
    if (this.disposed) return;
    const cwd = this.options.stellaAppDir;
    const script = path.join(cwd, "packages", "desktop", "scripts", "tidy-packages.mjs");
    if (!(await fs.stat(script).catch(() => null))) return;
    const startedAt = Date.now();
    try {
      // Under Rune it also removes what Electron left: its packages, its binary and the
      // renderer's caches, including this one in userData (source/renderer-protocol.ts).
      const rendererCache = path.join(app.getPath("userData"), "Renderer Source Cache");
      const result = await run(process.execPath, [script, cwd, "--renderer-cache", rendererCache], {
        cwd,
        timeoutMs: 10 * 60_000,
        background: true,
      });
      const summary = result.stdout.trim().split("\n").pop() ?? "";
      this.options.log("app-source.packages-tidied", {
        code: result.code,
        ms: Date.now() - startedAt,
        ...(result.code === 0 ? { summary: summary.slice(0, 300) } : { message: result.stderr.trim().slice(-400) }),
      });
    } catch (error) {
      this.options.log("app-source.packages-tidied", { code: -1, message: errorMessage(error) });
    }
  }

  private async install(cwd: string) {
    const bun = process.env.STELLA_BUN_PATH?.trim() || "bun";
    const result = await run(bun, ["install", ...installSetArgs(cwd)], {
      cwd,
      env: this.options.launcherPreparesOnRelaunch
        ? { STELLA_SKIP_BROWSER_HYDRATE: "1", STELLA_SKIP_OFFICE_HYDRATE: "1" }
        : undefined,
      timeoutMs: 10 * 60_000,
    });
    if (result.code !== 0) {
      throw new Error(
        `bun install failed: ${result.stderr.trim().slice(-400)}`,
      );
    }
  }

  /** Fast cache-warm install for verified pure-JS dependency deltas (no lifecycle scripts). */
  private async installPureJs(cwd: string) {
    const bun = process.env.STELLA_BUN_PATH?.trim() || "bun";
    const result = await run(
      bun,
      ["install", "--frozen-lockfile", "--ignore-scripts", "--no-summary", ...installSetArgs(cwd)],
      { cwd, timeoutMs: 10 * 60_000 },
    );
    if (result.code !== 0) {
      throw new Error(
        `bun install (--ignore-scripts) failed: ${result.stderr.trim().slice(-400)}`,
      );
    }
  }

  /** Waits briefly for active host-owned voice/dictation/meeting/dialog interactions to settle before swapping. */
  private async waitForHostQuiet(): Promise<{ waited: boolean; stillBusyReason: string | null }> {
    let busyReason = await this.activeHostActivityReason();
    if (!busyReason) return { waited: false, stillBusyReason: null };
    const startedAt = performance.now();
    this.options.log("app-source.held-for-host-activity", { reason: busyReason });
    const rawWait = Number(process.env.STELLA_HOST_SWAP_QUIET_WAIT_MS);
    const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? rawWait : HOST_SWAP_QUIET_WAIT_MS;
    const until = startedAt + waitMs;
    while (!this.disposed && performance.now() < until && busyReason) {
      await delay(250);
      busyReason = await this.activeHostActivityReason();
    }
    this.options.log("app-source.host-activity-hold-ended", {
      ms: Math.round(performance.now() - startedAt),
      stillBusy: Boolean(busyReason),
      ...(busyReason ? { reason: busyReason } : {}),
    });
    return { waited: true, stillBusyReason: busyReason };
  }

  private identityEnv(
    cwd: string,
  ): Promise<NodeJS.ProcessEnv | undefined> {
    this.cachedIdentityEnv ??= gitRaw(cwd, ["var", "GIT_COMMITTER_IDENT"]).then((res) =>
      res.code === 0
        ? undefined
        : {
            GIT_AUTHOR_NAME: "Stella",
            GIT_AUTHOR_EMAIL: "stella@localhost",
            GIT_COMMITTER_NAME: "Stella",
            GIT_COMMITTER_EMAIL: "stella@localhost",
          },
    );
    return this.cachedIdentityEnv;
  }

  private async waitForRecording() {
    if (!this.options.recordingOpen?.()) return;
    this.heldForRecording = true;
    this.publish({ ...this.state, heldForRecording: true });
    this.options.log("app-source.held-for-recording", {});
    const until = performance.now() + RECORDING_HOLD_MAX_MS;
    while (!this.disposed && performance.now() < until && this.options.recordingOpen?.()) await delay(500);
    this.heldForRecording = false;
    const { heldForRecording: _held, ...rest } = this.state;
    this.publish(rest);
  }

  private async waitForReply() {
    const replying = this.options.replying;
    if (!replying || !(await replying().catch(() => false))) return false;
    this.heldForReply = true;
    this.publish({ ...this.state, heldForReply: true });
    this.options.log("app-source.held-for-reply", {});
    const startedAt = performance.now();
    const until = startedAt + REPLY_HOLD_MAX_MS;
    while (!this.disposed && performance.now() < until && (await replying().catch(() => false))) await delay(500);
    this.heldForReply = false;
    const { heldForReply: _held, ...rest } = this.state;
    this.publish(rest);
    this.options.log("app-source.reply-hold-ended", { ms: Math.round(performance.now() - startedAt) });
    return true;
  }

  private setBusy(busy: boolean) {
    this.busy = busy;
    this.publish({ ...this.state, busy });
  }

  private holdStateForRelaunch() {
    this.relaunching = true;
    const timer = setTimeout(() => {
      this.relaunching = false;
      void this.refresh();
    }, RELAUNCH_STATE_HOLD_MS);
    timer.unref?.();
  }

  private publish(next: AppSourceState) {
    this.state = next;
    if (this.relaunching) return;
    const json = JSON.stringify(next);
    if (json === this.publishedState) return;
    this.publishedState = json;
    this.options.broadcast(next);
  }

  refresh(): Promise<void> {
    if (this.disposed || this.busy || this.handoverPending) return Promise.resolve();
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    const refreshing = (async () => {
      do {
        this.refreshAgain = false;
        try {
          const next = await this.readState();
          this.publish({
            ...next,
            busy: this.busy,
            ...(this.heldForRecording ? { heldForRecording: true } : {}),
            ...(this.heldForReply ? { heldForReply: true } : {}),
          });
          this.auto.wake();
        } catch (error) {
          this.options.log("app-source.refresh-failed", {
            message: errorMessage(error),
          });
        }
      } while (this.refreshAgain && !this.disposed);
    })().finally(() => {
      this.refreshing = null;
    });
    this.refreshing = refreshing;
    return refreshing;
  }

  private async readState(): Promise<Omit<AppSourceState, "busy">> {
    const cwd = this.options.stellaAppDir;
    const forkRef = this.forkBranch ? `${FORK_REF_PREFIX}${this.forkBranch}` : null;
    const refPatterns = [DRAFT_REF_PREFIX, UPSTREAM_REF, RETURNED_FROM_REF];
    if (forkRef) refPatterns.push(forkRef);
    const [head, worktrees, refsOut] = await Promise.all([
      git(cwd, ["rev-parse", "HEAD"]).then((sha) => (this.knownHead = sha)),
      this.listWorktreesFast(cwd),
      git(cwd, [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)%00%(subject)",
        ...refPatterns,
      ]),
    ]);
    const knownRefs = new Map<string, KnownRef>();
    const draftLines: Array<{ refname: string; sha: string; subject: string }> = [];
    for (const line of refsOut.split("\n")) {
      if (!line) continue;
      const [refname = "", sha = "", subject = ""] = line.split("\0");
      if (!refname || !sha) continue;
      knownRefs.set(refname, { sha, subject });
      if (refname.startsWith(DRAFT_REF_PREFIX)) {
        draftLines.push({ refname, sha, subject });
      }
    }
    const upstreamTip = knownRefs.get(UPSTREAM_REF)?.sha ?? "";
    if (!this.options.installed) {
      return {
        remote: { status: "none", count: 0 },
        upstream: NO_UPSTREAM,
        recent: (await this.readRecentCached(cwd, head, upstreamTip)).map((row) => row.commit),
        developerCheckout: true,
        waiting: [],
        skipped: [],
        autoUpdate: true,
      };
    }
    const inProgress = new Set(worktrees.map((tree) => tree.branch));
    const tips = new Set<string>(draftLines.map((entry) => entry.sha));
    const [draftCandidates, recentRows, upstreamOffer] = await Promise.all([
      Promise.all(
        draftLines.map(async ({ refname, sha, subject }): Promise<FoundDraft | null> => {
          const name = refname.slice(DRAFT_REF_PREFIX.length);
          if (!isDraftName(name) || inProgress.has(refname) || sha === head) return null;
          const ahead = await this.isAncestorCached(cwd, head, sha);
          if (!ahead && (await this.isAncestorCached(cwd, sha, head))) return null;
          const [agentId, shape] = await Promise.all([
            this.agentOf(cwd, DRAFT_AGENTS_DIR, name),
            this.draftShape(cwd, head, sha),
          ]);
          const userApplies = await this.userApplies(cwd, name, agentId ?? undefined);
          return {
            name,
            subject,
            sha,
            stale: !ahead,
            ...(agentId ? { agentId } : {}),
            ...(userApplies ? { userApplies: true } : {}),
            ...shape,
          };
        }),
      ),
      this.readRecentCached(cwd, head, upstreamTip),
      this.upstreamTracked ? this.offerFrom(cwd, head, UPSTREAM_REF, null, knownRefs) : Promise.resolve(null),
    ]);
    const drafts = draftCandidates.filter((draft): draft is FoundDraft => draft !== null);
    await this.pruneRejections(cwd, tips);
    const recent = recentRows.map((row) => row.commit);
    const forkOffer = forkRef
      ? await this.offerFrom(
          cwd,
          head,
          forkRef,
          upstreamOffer?.real ? UPSTREAM_REF : null,
          knownRefs,
        )
      : null;
    const drafting = worktrees.some((tree) =>
      tree.branch?.startsWith(DRAFT_REF_PREFIX),
    );
    if (!drafting && forkRef && forkOffer?.catchUp) {
      this.catchUpLater(forkRef, forkOffer.tip, head);
    } else if (!drafting && upstreamOffer?.catchUp) {
      this.catchUpLater(UPSTREAM_REF, upstreamOffer.tip, head);
    }
    const skippedNow = await this.skippedKeys(cwd);
    const jobs: PrepareJob[] = [];
    const identityEnv = () => this.identityEnv(cwd);
    const preparedFor = async (
      job: Omit<PrepareJob, "head" | "identityEnv">,
      keys: string[],
    ) => {
      if (keys.some((key) => skippedNow.has(key))) return true;
      jobs.push({ ...job, head, identityEnv });
      return await this.preparer.isReady(head, job.tip, job.resolve);
    };
    const shown: FoundDraft[] = [];
    for (const draft of drafts) {
      const prepared = await preparedFor(
        {
          tip: draft.sha,
          ref: `${DRAFT_REF_PREFIX}${draft.name}`,
          subject: draft.subject,
          trustIdenticalTree: false,
        },
        [`draft:${draft.sha}`, `version:${draft.sha}`],
      );
      if (prepared) shown.push(draft);
    }
    const readyShown = shown.filter((draft) => !draft.stale);
    await this.takeIncoming(this.requests);
    if (this.upstreamTracked) await this.followRequested(cwd, await this.loadIntent());
    const intent = await this.loadIntent();
    let upstreamShown = false;
    let conflicts: AppSourceConflicts | undefined;
    this.versionReady = null;
    this.versionConflicts = null;
    this.autoVersion = null;
    const version = upstreamOffer?.real ? upstreamOffer.tip : null;
    let preparing: AppSourcePreparing | null = null;
    let offeredPhase: AppSourceService["offeredPhase"] = "other";
    if (version) {
      const target = await this.updateTarget(cwd, head, version);
      const resolve = await this.resolveLevel(head, version, target.tip);
      const ready = await preparedFor(
        {
          tip: target.tip,
          ref: target.ref,
          subject: `${UPSTREAM_MERGE_SUBJECT} ${version.slice(0, 12)}`,
          trustIdenticalTree: true,
          resolve,
        },
        [`version:${version}`],
      );
      if (!ready) preparing = this.preparer.progressFor(head, target.tip);
      offeredPhase = ready ? "other" : preparing?.merge ? "merge" : "preparing";
      // A clash being merged for an automatic update shows nothing: Update appears once it is ready to go in.
      if (preparing?.merge && this.autoUpdateOn()) preparing = null;
      const record = await this.preparer.peek(head, target.tip);
      if (record) void this.shareResult(version, head, record);
      if (ready && record?.plan?.kind === "conflict" && !record.to) {
        conflicts = this.conflictsToShow(version, record);
        upstreamShown = conflicts !== undefined;
        this.versionConflicts = conflicts ?? null;
        offeredPhase = "merge";
      } else {
        upstreamShown = ready;
        if (ready && record?.to) this.versionReady = version;
        if (ready && record?.to) offeredPhase = "ready";
      }
      // A merge made elsewhere (the account's recorded result, or the fork holding it) was checked to bring only this
      // version onto this computer's own (`updateTarget`): once prepared here it goes in like the version itself.
      if (ready && (target.ref === UPSTREAM_REF || installsItself(record))) this.autoVersion = version;
    }
    const wantedVersion =
      version !== null &&
      intent.wanted.some((entry) => entry.kind === "version" && entry.version === version);
    // The account's own Stella is never offered or skipped: once prepared, it comes in by itself.
    const forkReady =
      forkRef && forkOffer?.real
        ? await preparedFor(
            {
              tip: forkOffer.tip,
              ref: forkRef,
              subject: `${REMOTE_MERGE_SUBJECT} ${forkOffer.tip.slice(0, 12)}`,
              trustIdenticalTree: false,
            },
            [],
          )
        : false;
    void this.preparer.want(jobs);
    const [remote, upstream] = await Promise.all([
      forkRef && forkReady ? this.compareRef(cwd, head, forkRef, knownRefs) : null,
      upstreamShown ? this.compareRef(cwd, head, UPSTREAM_REF, knownRefs) : null,
    ]);
    const merge = await this.mergeStatus(
      cwd,
      head,
      inProgress,
      (name) => readyShown.some((draft) => draft.name === name),
      knownRefs,
    );
    const pending = merge && isMerging(merge.status) ? merge.record : null;
    const merging = pending?.from ?? null;
    const offered: AppSourceWaiting[] = [];
    const versionTip = version && (upstreamShown || wantedVersion) ? version : null;
    const updateDraft = readyShown.find((draft) =>
      versionTip
        ? draft.name === mergeDraftName(versionTip)
        : isUpdateDraft(draft.name),
    );
    const autoWanted =
      version !== null &&
      intent.wanted.some((entry) => entry.kind === "version" && entry.version === version && entry.auto);
    const autoReady = autoWanted && (updateDraft !== undefined || this.versionReady === version);
    if (versionTip || updateDraft) {
      const agentId =
        updateDraft?.agentId ??
        (pending?.from === "upstream" ? pending.agent?.threadId : undefined);
      const adding = merging === "upstream" || (wantedVersion && !autoReady);
      const clash = conflicts && !updateDraft && merging !== "upstream" && !wantedVersion ? conflicts : undefined;
      // Nobody asked for it here: an automatic update is merging it, or is about to. It shows once it can go in, or
      // once the automatic update gave up on it (then Update and the clash are shown, for the user to take it).
      const byItself = adding ? autoWanted : clash !== undefined && this.autoMergesSoon(version, intent);
      offered.push({
        kind: "version",
        key: `version:${versionTip ?? updateDraft!.sha}`,
        adding,
        ...(updateDraft ? { draft: updateDraft.name } : {}),
        ...(agentId ? { agentId } : {}),
        ...(clash ? { conflicts: clash } : {}),
        ...(byItself ? { byItself: true as const } : {}),
      });
    }
    this.readyMergeDrafts = new Set(
      readyShown.filter((draft) => isRemoteMergeDraft(draft.name)).map((draft) => draft.name),
    );
    const named = forkRef && forkOffer?.real && forkReady ? await this.forkChange(cwd, head, forkOffer.tip) : null;
    this.accountChange =
      forkRef && forkOffer && named
        ? {
            head,
            tip: forkOffer.tip,
            named: named.sha,
            ...(named.base ? { base: named.base } : {}),
            summary: named.subject,
            device: await this.forkDevice(cwd),
          }
        : null;
    for (const draft of shown) {
      if (isStellaDraft(draft.name)) continue;
      const { subject, ...rest } = draft;
      offered.push({
        kind: "draft",
        key: `draft:${draft.sha}`,
        adding:
          (merging === "draft" && pending?.draft === draft.name) ||
          (!draft.stale &&
            intent.wanted.some((entry) => entry.kind === "draft" && entry.name === draft.name)),
        summary: subject || draft.name,
        ...rest,
      });
    }
    if (
      pending?.from === "draft" &&
      !offered.some((offer) => offer.kind === "draft" && offer.name === pending.draft)
    ) {
      const subject = (
        await gitRaw(cwd, ["log", "-1", "--format=%s", `${DRAFT_REF_PREFIX}${pending.draft}`])
      ).stdout.trim();
      const agentId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, pending.draft);
      offered.push({
        kind: "draft",
        key: `draft:${pending.tip}`,
        adding: true,
        name: pending.draft,
        summary: subject || pending.draft,
        sha: pending.tip,
        stale: true,
        files: 0,
        restart: false,
        interfaceOnly: false,
        ...(agentId ? { agentId } : {}),
      });
    }
    this.offeredKeys = offered.map((offer) => offer.key);
    this.offeredVersion = version;
    this.offeredPhase = offeredPhase;
    const skipped = skippedNow;
    await this.pruneWanted(cwd, head, intent, drafts, worktrees);
    const arrived =
      intent.arrived &&
      (await this.isAncestorCached(cwd, intent.arrived.revert ?? intent.arrived.sha, head).catch(() => false))
        ? intent.arrived
        : null;
    return {
      ...(arrived && Date.now() - arrived.at < WANTED_MAX_AGE_MS
        ? {
            arrived: {
              sha: arrived.sha,
              from: arrived.from,
              ...(arrived.change ? { change: arrived.change } : {}),
              date: arrived.at,
              undone: Boolean(arrived.revert),
              flip: arrived.revert ?? arrived.sha,
            },
          }
        : {}),
      remote: remote
        ? { status: remote.status, count: remote.count }
        : { status: "none", count: 0 },
      upstream: upstream ?? NO_UPSTREAM,
      recent,
      developerCheckout: false,
      autoUpdate: this.autoUpdateOn(),
      ...(this.notShared ? { notShared: this.notShared } : {}),
      waiting: offered.filter((offer) => offer.adding || !skipped.has(offer.key)),
      skipped: offered.filter((offer) => !offer.adding && skipped.has(offer.key)),
      ...(pending ? { merging: { from: pending.from, draft: pending.draft } } : {}),
      ...(preparing && !pending ? { preparing } : {}),
    };
  }

  /** One live intent per service: concurrent first loads share one read, so no writer's change lands on a copy. */
  private async loadIntent(): Promise<UpdateIntent> {
    if (this.intent) return this.intent;
    this.intentLoad ??= this.commonDir(this.options.stellaAppDir)
      .then(readIntent)
      .then(async (loaded) => {
        const cutShort = loaded.autoTaking;
        if (cutShort) await this.settleCutShort(loaded, cutShort);
        this.intent ??= loaded;
        if (cutShort) void this.saveIntent(() => {});
        return this.intent;
      })
      .finally(() => {
        this.intentLoad = null;
      });
    return await this.intentLoad;
  }

  /**
   * Settles an automatic try whose own generation never did (it swapped this generation in, ended Stella, or was cut
   * short), by what the checkout holds now, never by the try having happened: in HEAD, it is done; otherwise it was
   * taken back or never landed, and is tried again, up to AUTO_CUT_SHORT_TRIES before it is left for Update. Before
   * this, every such try counted as done, and a version taken back right after it went in was never tried again (#74).
   */
  private async settleCutShort(loaded: UpdateIntent, version: string) {
    loaded.autoTaking = null;
    const cwd = this.options.stellaAppDir;
    const head = await git(cwd, ["rev-parse", "HEAD"]).catch(() => null);
    const kept = head !== null && (await isAncestorStrict(cwd, version, head).catch(() => false));
    const before = loaded.autoCutShort?.version === version ? loaded.autoCutShort.tries : 0;
    const tries = kept ? before : before + 1;
    const outcome = kept ? "kept" : tries >= AUTO_CUT_SHORT_TRIES ? "given-up" : "retry";
    if (outcome === "given-up") this.options.onUpdateFailed?.(version, "taken_back");
    if (outcome === "retry") {
      loaded.autoCutShort = { version, tries };
    } else {
      loaded.autoDone = [...loaded.autoDone.filter((done) => done !== version), version];
      if (loaded.autoCutShort?.version === version) loaded.autoCutShort = null;
    }
    this.options.log("app-source.auto-update-settled-at-start", {
      version: version.slice(0, 12),
      outcome,
      head: head?.slice(0, 12) ?? "unknown",
      ...(outcome === "kept" ? {} : { tries }),
    });
  }

  /**
   * Applies `change` to a copy of the saved intent and keeps it only once that copy is on disk: what this computer acts
   * on is always what a relaunch would read. False (nothing changed) when the write failed.
   */
  private async saveIntent(change: (intent: UpdateIntent) => void | boolean) {
    if (this.replaced) {
      // A replaced generation's intent is a copy from before the swap: written whole, it would undo what the running
      // generation saved since (a version it refused, say).
      console.error("[app-source] refused to save the update intent: this host generation was replaced");
      return false;
    }
    const commonDir = await this.commonDir(this.options.stellaAppDir);
    const write = this.intentWrites.then(async () => {
      const next = structuredClone(await this.loadIntent());
      if (change(next) === false) return true;
      try {
        await writeIntent(commonDir, next);
      } catch (error) {
        this.options.log("app-source.intent-write-failed", { message: errorMessage(error) });
        return false;
      }
      this.intent = next;
      return true;
    });
    this.intentWrites = write.then(
      () => undefined,
      () => undefined,
    );
    return await write;
  }

  /**
   * Saves `entry` in its slot (the version, or its draft) as a compare-and-set on what was there when it was checked.
   * A version entry only moves forward: asking for an ancestor of the version already wanted changes nothing. With
   * `replaces` (the saved entry this is an update of), it is saved only while that very entry is still the one
   * pending: one retired, moved on or replaced meanwhile isn't brought back. "skipped" when it wasn't for saving,
   * "unsaved" when it was but couldn't be written (or kept racing other writers).
   */
  private async want(entry: Wanted, replaces?: Wanted): Promise<"saved" | "skipped" | "unsaved"> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const seen = slotOf(await this.loadIntent(), entry);
      if (replaces && !sameWanted(seen, replaces)) return "skipped";
      if (await this.movesBack(seen, entry)) return "skipped";
      let raced = false;
      let off = false;
      const saved = await this.saveIntent((intent) => {
        if (!sameWanted(slotOf(intent, entry), seen)) {
          raced = true;
          return;
        }
        // An automatic entry isn't saved once automatic updates are off: it would hold "adding" with nothing to do.
        if (!this.automaticAllowed(entry, intent)) {
          off = true;
          return false;
        }
        // Never downgraded: a version asked for (here or on the account) stays asked for when an automatic try of it
        // saves its progress (`task`), so turning automatic updates off never drops the user's request.
        const asked = intent.wanted.find(
          (other): other is VersionWanted =>
            entry.kind === "version" && entry.auto === true && other.kind === "version" && other.version === entry.version && !other.auto,
        );
        const saving: Wanted = asked && entry.kind === "version" ? { ...asked, ...(entry.task ? { task: true as const } : {}) } : entry;
        intent.wanted = [
          ...intent.wanted.filter((other) =>
            entry.kind === "version"
              ? other.kind !== "version"
              : !(other.kind === "draft" && other.name === entry.name),
          ),
          saving,
        ];
      });
      if (!saved) return "unsaved";
      if (off) return "skipped";
      if (!raced) return "saved";
    }
    return "unsaved";
  }

  private async movesBack(pending: Wanted | null, entry: { kind: Wanted["kind"]; version?: string }) {
    return Boolean(
      entry.kind === "version" &&
        entry.version &&
        pending?.kind === "version" &&
        pending.version !== entry.version &&
        (await isAncestor(this.options.stellaAppDir, entry.version, pending.version)),
    );
  }

  /**
   * A version entry asks for that version or anything newer: each published version holds the ones before it, and
   * this computer only ever prepares and offers the tip it follows. So an entry whose version that tip holds moves
   * to the tip (and is prepared, applied and retired as the tip), and one that can never be offered is retired rather
   * than left waiting: the tip moved on without it, or it brings the version the launcher went back from (not taken
   * again until a newer one is published). An entry for a version published after the tip this computer has fetched
   * waits for that fetch; one already here is left for `pruneWanted` to retire as arrived.
   */
  private async followRequested(cwd: string, intent: UpdateIntent) {
    const entry = intent.wanted.find(
      (wanted): wanted is Extract<Wanted, { kind: "version" }> => wanted.kind === "version",
    );
    if (!entry) return;
    const tip = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`])).stdout.trim();
    if (!tip) return;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    if (await isAncestor(cwd, entry.version, head)) return;
    let next: Extract<Wanted, { kind: "version" }> | null = entry;
    if (tip !== entry.version && (await isAncestor(cwd, entry.version, tip))) {
      const { task: _task, ...rest } = entry;
      next = { ...rest, version: tip, upstream: tip };
    } else if (tip !== entry.version) {
      const known = (await gitRaw(cwd, ["cat-file", "-e", `${entry.version}^{commit}`])).code === 0;
      const notFetchedYet = known
        ? await isAncestor(cwd, tip, entry.version)
        : entry.upstream === undefined || entry.upstream === tip;
      if (!notFetchedYet) next = null;
    }
    const returnedFrom = Boolean(next && (await this.bringsReturnedFrom(cwd, head, UPSTREAM_REF, next.version)));
    if (returnedFrom) next = null;
    if (next === entry) return;
    this.options.log(next ? "app-source.update-request-moved" : "app-source.update-request-retired", {
      version: entry.version.slice(0, 12),
      tip: tip.slice(0, 12),
      from: entry.from ? "elsewhere" : "here",
      ...(returnedFrom ? { reason: "returned-from" } : {}),
    });
    await this.saveIntent((current) => {
      if (!sameWanted(pendingVersion(current), entry)) return;
      current.wanted = [
        ...current.wanted.filter((other) => other.kind !== "version"),
        ...(next ? [next] : []),
      ];
    });
  }

  private async pruneWanted(
    cwd: string,
    head: string,
    intent: UpdateIntent,
    ready: FoundDraft[],
    worktrees: Awaited<ReturnType<typeof listWorktrees>>,
  ) {
    // `intent` is the live saved intent, and other writers replace its list while this awaits Git: only the entries
    // inspected here, from this snapshot, can be dropped. One added meanwhile is left for the next pass.
    const scanned = [...intent.wanted];
    const dropped: Wanted[] = [];
    let arrived: Extract<Wanted, { kind: "version" }> | null = null;
    for (const entry of scanned) {
      if (Date.now() - entry.at >= WANTED_MAX_AGE_MS) {
        dropped.push(entry);
        continue;
      }
      if (entry.kind === "version") {
        if (await isAncestor(cwd, entry.version, head)) {
          arrived = entry;
          dropped.push(entry);
          continue;
        }
      } else {
        const ref = `${DRAFT_REF_PREFIX}${entry.name}`;
        const exists = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code === 0;
        const drafting = worktrees.some((tree) => tree.branch === ref);
        const merging = this.merge?.draft === entry.name;
        if (
          (!exists && !drafting && !merging) ||
          (!drafting && !merging && ready.some((draft) => draft.name === entry.name && draft.stale))
        ) {
          dropped.push(entry);
          continue;
        }
      }
    }
    if (dropped.length > 0) {
      await this.saveIntent((current) => {
        current.wanted = current.wanted.filter((entry) => !dropped.some((gone) => sameWanted(gone, entry)));
        if (arrived && current.arrived?.version !== arrived.version) {
          current.arrived = {
            sha: head,
            version: arrived.version,
            from: arrived.from?.device ?? null,
            at: Date.now(),
          };
        }
      });
    }
  }

  private async updateTarget(cwd: string, head: string, version: string) {
    const result = this.updates.get(version)?.result ?? null;
    const own = result ? await this.preparer.peek(head, version) : null;
    if (result && own?.to !== result.sha) {
      const known = (await gitRaw(cwd, ["cat-file", "-e", `${result.sha}^{commit}`])).code === 0;
      if (!known) {
        void this.fetchResult(version, result.sha);
      } else if (await this.usableResult(cwd, head, result.sha, version)) {
        return { ref: result.sha, tip: result.sha };
      } else {
        this.resultUnusable = result.sha;
      }
    }
    const ref = (await this.mergedElsewhere(cwd, version)) ?? UPSTREAM_REF;
    const tip = ref === UPSTREAM_REF ? version : await git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
    // The account's fork holding exactly the published version (another computer took it and pushed it on) is the
    // version itself, not a merge made elsewhere: it is taken as published, automatic updates included.
    return { ref: tip === version ? UPSTREAM_REF : ref, tip };
  }

  private async usableResult(cwd: string, head: string, merged: string, version: string) {
    if (!(await isAncestor(cwd, version, merged))) return false;
    const extra = await gitRaw(cwd, [
      "rev-list",
      "--no-merges",
      "--right-only",
      "--cherry-pick",
      "--max-count=1",
      `${head}...${merged}`,
      `^${version}`,
    ]);
    return extra.code === 0 && extra.stdout.trim() === "";
  }

  /**
   * Fetches the merge another computer recorded for `version`: its own tag first (pushed before the result was
   * recorded), then the version's tag (all an older desktop pushes). One that isn't there yet is looked for again with
   * backoff, and at once when the account's record of it changes.
   */
  private async fetchResult(version: string, sha: string) {
    if (this.fetchingResult === sha || this.disposed) return;
    const wait = this.resultWait.get(sha);
    if (wait && steadyNow() < wait.at) return;
    this.fetchingResult = sha;
    const cwd = this.options.stellaAppDir;
    let found = false;
    try {
      const fork = (await this.sourceAccess({ lookForFork: true }))?.fork;
      if (!fork) return;
      for (const tag of [updateResultObjectTag(sha), updateResultTag(version)]) {
        const fetched = await gitRaw(
          cwd,
          ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", fork.remote, `+refs/tags/${tag}:${RESULT_REF}`],
          { env: fetchEnv(fork.token), timeoutMs: 5 * 60_000 },
        );
        if (fetched.code !== 0) {
          this.options.log("app-source.update-result-fetch-failed", { tag: tag.split("/")[0], message: fetched.stderr.trim().slice(-300) });
          continue;
        }
        if ((await gitRaw(cwd, ["cat-file", "-e", `${sha}^{commit}`])).code === 0) {
          found = true;
          break;
        }
      }
    } catch (error) {
      this.options.log("app-source.update-result-fetch-failed", { message: errorMessage(error) });
    } finally {
      this.fetchingResult = null;
    }
    if (found) {
      this.ancestorCache.clear();
      this.resultWait.delete(sha);
      this.options.log("app-source.update-result-fetched", { version: version.slice(0, 12) });
      void this.refresh();
      return;
    }
    const failures = (this.resultWait.get(sha)?.failures ?? 0) + 1;
    if (this.resultWait.size > 16) this.resultWait.clear();
    this.resultWait.set(sha, { failures, at: steadyNow() + retryInMs(failures) });
  }

  private async resolveLevel(head: string, version: string, tip: string): Promise<ResolveLevel> {
    const record = await this.preparer.peek(head, tip);
    const rerereFailed =
      record?.plan?.kind === "conflict" && !record.to && record.resolve !== undefined && record.resolve !== "none";
    if (!rerereFailed || !this.options.modelResolve) return "rerere";
    if (this.waitingOnOther(version, head)) return "rerere";
    const update = this.updates.get(version) ?? null;
    const me = this.options.getDeviceId?.();
    if (update?.unresolved && update.preparer && update.preparer.deviceId !== me && update.preparer.base === head) {
      return "rerere";
    }
    const intent = await this.loadIntent();
    if (intent.wanted.some((entry) => entry.kind === "version" && entry.version === version)) {
      return "model";
    }
    return (await this.mayMergeInBackground(version, head)) ? "model" : "rerere";
  }

  private async paidPlan(): Promise<boolean | null> {
    if (this.plan && steadyNow() - this.plan.at < PLAN_TTL_MS) return this.plan.paid;
    const baseUrl = this.backendUrl();
    if (!baseUrl || !this.options.hasConnectedAccount()) return null;
    try {
      const status = await this.backendClient(baseUrl).read("billing.status", {}, { timeoutMs: 15_000 });
      this.plan = { paid: status.plan !== "free", at: steadyNow() };
    } catch (error) {
      this.options.log("app-source.plan-unknown", { message: errorMessage(error) });
      this.plan = { paid: null, at: steadyNow() - PLAN_TTL_MS + 60_000 };
    }
    return this.plan.paid;
  }

  private ownsMerge(version: string) {
    const me = this.options.getDeviceId?.();
    const update = this.updates.get(version);
    return Boolean(
      me && update && update.preparer?.deviceId === me && !update.result && !update.unresolved,
    );
  }

  /**
   * Whose merge brings `version` onto a checkout at `head`. The account's claim
   * (one row per version, taken atomically by the backend) names one computer
   * and the HEAD it merges from: computers at that same HEAD share its merge,
   * model or task, and take its result; a computer at another HEAD carries
   * changes that merge doesn't have, so it merges its own.
   */
  private mergeFor(version: string, head: string | null): "none" | "mine" | "shared" | "own" {
    const me = this.options.getDeviceId?.();
    const update = this.updates.get(version) ?? null;
    const preparer = update?.preparer;
    if (!update || !preparer) return "none";
    if (preparer.deviceId === me) return "mine";
    if (head && preparer.base !== head) return "own";
    if (update.result) return "shared";
    return serverNow() - preparer.at < UPDATE_PREPARER_STALE_MS ? "shared" : "none";
  }

  private waitingOnOther(version: string, head: string | null = this.knownHead) {
    const update = this.updates.get(version) ?? null;
    return !update?.result && this.mergeFor(version, head) === "shared";
  }

  private async mayMergeInBackground(version: string, head: string) {
    const me = this.options.getDeviceId?.();
    const baseUrl = this.backendUrl();
    if (!me || !baseUrl || !this.options.hasConnectedAccount()) return false;
    if ((await this.paidPlan()) !== true) return false;
    if (this.ownsMerge(version) || this.mergeFor(version, head) === "own") return true;
    const update = this.updates.get(version) ?? null;
    if (update?.result || update?.unresolved || this.waitingOnOther(version, head)) return false;
    const last = this.claimTried.get(version) ?? 0;
    if (steadyNow() - last < CLAIM_RETRY_MS) return false;
    this.claimTried.set(version, steadyNow());
    try {
      const { update: claimed } = await this.backendClient(baseUrl).call("appSource.claimUpdate", {
        version,
        deviceId: me,
        device: accountDeviceName(),
        base: head,
      });
      this.noteUpdate(claimed);
      const owner = this.mergeFor(version, head);
      const mine = this.ownsMerge(version) || owner === "own";
      this.options.log("app-source.merge-claimed", { version: version.slice(0, 12), mine, owner });
      return mine;
    } catch (error) {
      this.options.log("app-source.merge-claim-failed", { message: errorMessage(error) });
      return false;
    }
  }

  private conflictsToShow(version: string, record: PreparedUpdate): AppSourceConflicts | undefined {
    const files = record.unresolved ?? [];
    if (record.resolve === "model") return { files, why: "unsure" };
    if (this.waitingOnOther(version) || this.ownsMerge(version)) return undefined;
    const update = this.updates.get(version) ?? null;
    if (update?.unresolved && this.mergeFor(version, this.knownHead) !== "own") {
      return { files: files.length ? files : update.unresolved, why: "unsure" };
    }
    if (this.plan?.paid === false) return { files, why: "allowance" };
    if (this.plan?.paid === true && this.options.modelResolve && !update?.result) {
      const last = this.claimTried.get(version);
      if (last === undefined || steadyNow() - last < CLAIM_RETRY_MS) return undefined;
    }
    return { files, why: "unsure" };
  }

  private async shareResult(version: string, head: string, record: PreparedUpdate) {
    const me = this.options.getDeviceId?.();
    const baseUrl = this.backendUrl();
    if (!me || !baseUrl || !this.options.hasConnectedAccount()) return;
    const merged = Boolean(record.to && record.resolvedBy);
    const gaveUp = !record.to && record.resolve === "model";
    if (!merged && !gaveUp) return;
    const key = `${version}:${record.to ?? "unresolved"}`;
    if (this.reported.has(key)) return;
    const update = this.updates.get(version) ?? null;
    if ((update?.result && !this.recordedAsMine(update.result, record.to)) || (gaveUp && !this.ownsMerge(version))) return;
    this.reported.add(key);
    if (!(await this.publishResult(version, head, merged ? record.to : null, record.unresolved))) {
      this.reported.delete(key);
    }
  }

  /** The account's recorded result is this merge, recorded from here (its tag may still need pushing). */
  private recordedAsMine(result: { sha: string; deviceId: string }, to: string | null | undefined) {
    return Boolean(to) && result.sha === to && result.deviceId === this.options.getDeviceId?.();
  }

  private async publishResult(version: string, base: string, to: string | null, unresolved?: string[]) {
    const me = this.options.getDeviceId?.();
    const baseUrl = this.backendUrl();
    if (!me || !baseUrl || !this.options.hasConnectedAccount()) return false;
    // The account's one result belongs to the HEAD it was claimed for; a merge
    // from another HEAD would take its place and the computers at that HEAD
    // could not use it.
    if (this.mergeFor(version, base) === "own") return true;
    try {
      const record = () =>
        this.backendClient(baseUrl).call("appSource.updatePrepared", {
          version,
          deviceId: me,
          device: accountDeviceName(),
          base,
          result: to,
          ...(to ? {} : { unresolved: (unresolved ?? []).slice(0, 200) }),
        });
      // The merge itself goes up first, under a tag only it can have: a result is recorded only once its commit can
      // be fetched, so no computer is ever told to use a merge that isn't there (and waits on it, or claims it again).
      const fork = to ? await this.forkAccess() : null;
      if (to) {
        if (!fork) throw new Error("No fork to share the merged version through.");
        await git(
          this.options.stellaAppDir,
          ["push", "--quiet", fork.remote, `+${to}:refs/tags/${updateResultObjectTag(to)}`],
          { env: pushEnv(fork.token), timeoutMs: 5 * 60_000 },
        );
      }
      const { update: next } = await record();
      this.noteUpdate(next);
      if (to && fork) {
        // The backend records one result, for the claim's holder: only a merge it took as the account's moves the
        // version's tag (what older desktops fetch), so a computer whose claim passed on (it went quiet past the
        // claim's limit) never replaces the tag of the merge that is recorded.
        if (next.result?.sha !== to || next.result.deviceId !== me) {
          this.options.log("app-source.update-share-superseded", { version: version.slice(0, 12) });
          return true;
        }
        await git(
          this.options.stellaAppDir,
          ["push", "--quiet", fork.remote, `+${to}:refs/tags/${updateResultTag(version)}`],
          { env: pushEnv(fork.token), timeoutMs: 5 * 60_000 },
        );
        // Recorded again now the tag is there, so a computer that looked for it in between fetches it on this change.
        this.noteUpdate((await record()).update);
      }
      this.options.log("app-source.update-shared", { version: version.slice(0, 12), merged: Boolean(to) });
      return true;
    } catch (error) {
      this.options.log("app-source.update-share-failed", { message: errorMessage(error) });
      return false;
    }
  }

  private async shareTaskMerge(name: string, to: string) {
    if (!isUpdateDraft(name)) return;
    const cwd = this.options.stellaAppDir;
    const version = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`])).stdout.trim();
    if (!version || mergeDraftName(version) !== name || !(await isAncestor(cwd, version, to))) return;
    const update = this.updates.get(version) ?? null;
    if (update?.result && !this.recordedAsMine(update.result, to)) return;
    const base = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${to}^1`])).stdout.trim();
    if (!base) return;
    await Promise.race([this.publishResult(version, base, to), delay(6_000)]);
  }

  private noteUpdate(update: AppSourceUpdate) {
    this.updates.set(update.version, update);
  }

  private onUpdate(view: AppSourceViews["appSource.update"]["result"]) {
    // A backend from before automatic updates were the account's sends no `autoUpdate`: this computer's own holds.
    if (view.autoUpdate !== undefined) this.onAccountAutoUpdate(view.autoUpdate);
    const before = JSON.stringify([...this.updates.values()]);
    // A backend from before per-version preparation keeps one version, and its one request in `apply`.
    const updates = view.updates ?? (view.update ? [view.update] : []);
    const requests =
      view.requests ??
      (view.update?.apply ? [{ version: view.update.version, ...view.update.apply }] : []);
    this.updates.clear();
    for (const update of updates) this.noteUpdate(update);
    this.requests = requests;
    void this.takeIncoming(requests);
    void this.flushAnnounce();
    if (before !== JSON.stringify([...this.updates.values()])) {
      // A result recorded (or recorded again) since: looked for at once, whatever its backoff.
      this.resultWait.clear();
      void this.refresh();
    }
  }

  /**
   * Update pressed on any computer of the account is for all of them (older desktops sent a choice; it's ignored).
   * Each request (`version` at `at`) is acknowledged once here, and every one still live is seen, so a computer that
   * was offline takes what was asked while it was away, whatever else was claimed or asked for since. A request for a
   * version this computer hasn't fetched yet waits, unacknowledged, until a later pass has it: only then can it be
   * ordered against what is already wanted, which never moves back to an older version.
   */
  private takeIncoming(requests: AppSourceUpdateRequest[]) {
    const next = this.incoming.then(() => this.takeRequests(requests));
    this.incoming = next.catch((error: unknown) =>
      this.options.log("app-source.incoming-failed", { message: errorMessage(error) }),
    );
    return this.incoming;
  }

  private takeIncomingLater() {
    this.incomingFailures += 1;
    if (this.incomingTimer || this.disposed) return;
    this.incomingTimer = setTimeout(() => {
      this.incomingTimer = null;
      void this.takeIncoming(this.requests);
    }, retryInMs(this.incomingFailures));
    this.incomingTimer.unref?.();
  }

  private async takeRequests(requests: AppSourceUpdateRequest[]) {
    const me = this.options.getDeviceId?.();
    if (!me) return;
    const intent = await this.loadIntent();
    const cwd = this.options.stellaAppDir;
    const fresh: AppSourceUpdateRequest[] = [];
    for (const request of requests) {
      if (request.deviceId === me || intent.handled.includes(requestKey(request))) continue;
      const live = serverNow() - request.at < WANTED_MAX_AGE_MS;
      const known = (await gitRaw(cwd, ["cat-file", "-e", `${request.version}^{commit}`])).code === 0;
      if (live && !known) {
        if (!this.unfetchedRequests.has(requestKey(request))) {
          if (this.unfetchedRequests.size > 64) this.unfetchedRequests.clear();
          this.unfetchedRequests.add(requestKey(request));
          this.options.log("app-source.update-request-unfetched", { version: request.version.slice(0, 12) });
        }
        continue;
      }
      fresh.push(request);
    }
    if (fresh.length === 0) return;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    let take: AppSourceUpdateRequest | null = null;
    for (const request of [...fresh].sort((a, b) => a.at - b.at)) {
      const live = serverNow() - request.at < WANTED_MAX_AGE_MS;
      const taken = live && !(await isAncestor(cwd, request.version, head));
      this.options.log("app-source.update-requested-elsewhere", { version: request.version.slice(0, 12), taken });
      if (!taken) continue;
      // Each published version holds the ones before it, so the newest asked for stands for them all.
      if (!take || !(await isAncestor(cwd, request.version, take.version))) take = request;
    }
    const seen = pendingVersion(await this.loadIntent());
    const wanted = take && !(await this.movesBack(seen, { kind: "version", version: take.version })) ? take : null;
    const upstream = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`])).stdout.trim();
    let raced = false;
    const saved = await this.saveIntent((current) => {
      // Ordered against the entry seen above: if another changed it meanwhile, these requests are taken again.
      if (!sameWanted(pendingVersion(current), seen)) {
        raced = true;
        return;
      }
      current.handled = [...current.handled.filter((key) => !fresh.some((r) => requestKey(r) === key)), ...fresh.map(requestKey)];
      const pending = current.wanted.find(
        (entry): entry is Extract<Wanted, { kind: "version" }> => entry.kind === "version",
      );
      if (!wanted) return;
      if (pending?.version === wanted.version) {
        // Asked for on the account while an automatic update was taking it: it is the user's request from now on (kept
        // through turning automatic updates off), with the progress the automatic try made (`task`).
        if (pending.auto) {
          const { auto: _auto, ...asked } = pending;
          current.wanted = [
            ...current.wanted.filter((entry) => entry.kind !== "version"),
            { ...asked, from: { deviceId: wanted.deviceId, device: wanted.device } },
          ];
        }
        return;
      }
      current.wanted = [
        ...current.wanted.filter((entry) => entry.kind !== "version"),
        {
          kind: "version",
          version: wanted.version,
          from: { deviceId: wanted.deviceId, device: wanted.device },
          at: Date.now(),
          upstream: upstream || null,
        },
      ];
    });
    // Not handled until that is on disk: the same requests are taken again.
    if (!saved) return this.takeIncomingLater();
    this.incomingFailures = 0;
    if (raced) {
      void this.takeIncoming(this.requests);
      return;
    }
    if (wanted) {
      this.wantSync("update");
      void this.refresh();
    }
  }

  /**
   * Update pressed here is for every computer on the account. Before this computer moves, the request is either saved
   * as owed by the signed-in account (sent until that account acknowledges it, across failures and relaunches) or
   * acknowledged by the account now; with neither, nothing moves here.
   */
  private async announceApply(version: string) {
    if (!this.options.hasConnectedAccount()) return;
    const owner = await this.currentOwner().catch(() => null);
    if (owner === null && !this.options.hasConnectedAccount()) return;
    if (owner) {
      const owed: Announce = { version, at: Date.now(), owner };
      if (
        await this.saveIntent((intent) => {
          intent.announces = [...intent.announces.filter((entry) => entry.owner !== owner), owed];
        })
      ) {
        await this.flushAnnounce();
        return;
      }
    }
    const me = this.options.getDeviceId?.();
    const baseUrl = this.backendUrl();
    if (!me || !baseUrl || (await this.sendAnnounce(baseUrl, me, version, owner || null)) !== "sent") {
      throw new PlainFailure("not-ready", "Couldn't save or send this update for your other computers.");
    }
  }

  private async flushAnnounce() {
    if (this.announcing || this.disposed) return;
    this.announcing = true;
    try {
      for (;;) {
        const owedAll = (await this.loadIntent()).announces;
        if (owedAll.length === 0) return;
        const me = this.options.getDeviceId?.();
        const baseUrl = this.backendUrl();
        if (!me || !baseUrl || !this.options.hasConnectedAccount()) return this.announceLater();
        const owner = await this.currentOwner().catch(() => null);
        if (owner === null) return this.announceLater();
        // Only the signed-in account's own request goes; the others wait for their account to sign in here again.
        const owed = owedAll.find((entry) => entry.owner === owner);
        if (!owed) return;
        const sent = await this.sendAnnounce(baseUrl, me, owed.version, owed.owner);
        if (sent !== "sent") return this.announceLater();
        const cleared = await this.saveIntent((intent) => {
          intent.announces = intent.announces.filter(
            (entry) => !(entry.owner === owed.owner && entry.at === owed.at && entry.version === owed.version),
          );
        });
        if (!cleared) return this.announceLater();
      }
    } finally {
      this.announcing = false;
    }
  }

  /**
   * Sends one Update request. With `owner`, every token the request carries is checked to be that account's, so an
   * account switched meanwhile never receives it ("other-account"); without one, it goes under the account signed in
   * now and only counts once acknowledged.
   */
  private async sendAnnounce(
    baseUrl: string,
    me: string,
    version: string,
    owner: string | null,
  ): Promise<"sent" | "other-account" | "failed"> {
    let otherAccount = false;
    const client =
      owner === null
        ? this.backendClient(baseUrl)
        : new BackendClient({
            baseUrl,
            getToken: async (request) => {
              const token = await this.options.getAuthToken(request);
              if (tokenSubject(token) !== owner) {
                otherAccount = true;
                throw new Error("Another account is signed in.");
              }
              return token;
            },
          });
    try {
      const call = client.call("appSource.applyUpdate", {
        version,
        deviceId: me,
        device: accountDeviceName(),
        targets: null,
      });
      const { update } = await Promise.race([
        call,
        delay(APPLY_ANNOUNCE_TIMEOUT_MS).then(() => {
          throw new Error("timed out");
        }),
      ]);
      this.noteUpdate(update);
      this.announceFailures = 0;
      this.options.log("app-source.update-announced", { version: version.slice(0, 12) });
      return "sent";
    } catch (error) {
      if (otherAccount) {
        this.options.log("app-source.update-announce-held", { version: version.slice(0, 12), reason: "other-account" });
        return "other-account";
      }
      this.announceFailures += 1;
      this.options.log("app-source.update-announce-failed", {
        message: errorMessage(error),
        failures: this.announceFailures,
      });
      return "failed";
    } finally {
      if (owner !== null) client.dispose();
    }
  }

  private announceLater() {
    if (this.announceTimer || this.disposed) return;
    this.announceTimer = setTimeout(() => {
      this.announceTimer = null;
      void this.flushAnnounce();
    }, retryInMs(Math.max(1, this.announceFailures)));
    this.announceTimer.unref?.();
  }

  /** What was asked for (here, on another computer, or a merge with the account's Stella), first one first. */
  private wantedCandidate(state: AppSourceState): AutoCandidate | null {
    const intent = this.intent;
    if (!intent || intent.wanted.length === 0) return null;
    // Called with what an automatic moment was judged on (see `TakeSource.approved`).
    let action: ((approved: string | null | undefined) => Promise<AppSourceActionResult>) | null = null;
    let chosen: Wanted | null = null;
    let applies: (() => Promise<string | null>) | null = null;
    let auto = false;
    // This try starts the merge task (nothing goes in by it).
    let dispatches = false;
    // Nobody on this computer asked for it (Update pressed on another one, or a merge with the account's Stella):
    // it goes in at the moment an automatic update would.
    let unasked = false;
    let label = "";
    for (const entry of intent.wanted) {
      auto = false;
      dispatches = false;
      unasked = false;
      applies = null;
      if (entry.kind === "version") {
        const offer = state.waiting.find(
          (candidate): candidate is Extract<AppSourceWaiting, { kind: "version" }> =>
            candidate.kind === "version" && candidate.key === `version:${entry.version}`,
        );
        if (!offer) continue;
        auto = entry.auto === true;
        // Switched off: an automatic entry isn't a candidate at all (the switch drops it), not one that ends at once.
        if (auto && !this.autoUpdateOn()) continue;
        unasked = entry.from !== null;
        if (offer.draft) {
          const name = offer.draft;
          action = (approved) => this.applyDraftFor(name, entry, approved);
          applies = () => this.draftTip(name);
        } else if (this.versionReady === entry.version) {
          action = (approved) =>
            this.exclusive((cwd) => this.takeUpstream(cwd, entry.version, { wanted: entry, saved: true, approved }));
          applies = () => this.preparedTo(entry.version);
        } else if (!entry.task && this.versionNeedsTask(entry)) {
          // For a merge task: nothing goes in by this try unless it was asked for here. `task` is saved by the dispatch
          // once the task has started, so a dispatch that fails leaves the entry to be tried again (with backoff).
          const approved = entry.auto === true || entry.from !== null ? false : undefined;
          dispatches = true;
          action = async () => {
            if (!this.versionNeedsTask(entry)) return { ok: true };
            return await this.exclusive((cwd) =>
              this.takeUpstream(cwd, entry.version, { wanted: entry, saved: true, approved }),
            );
          };
        }
        label = `version:${entry.version.slice(0, 12)}`;
      } else {
        const merge = this.readyMergeDrafts.has(entry.name);
        const ready =
          merge ||
          state.waiting.some(
            (offer) => offer.kind === "draft" && offer.name === entry.name && !offer.stale,
          );
        if (ready) {
          const name = entry.name;
          action = (approved) => this.applyDraftFor(name, entry, approved);
          if (merge) {
            unasked = true;
            applies = () => this.draftTip(name);
          }
        }
        label = `draft:${entry.name}`;
      }
      if (action) {
        chosen = entry;
        break;
      }
    }
    if (!action || !chosen) return null;
    const run = action;
    const tried = chosen;
    // An automatic merge (shown as nothing, `byItself`) whose task keeps failing to start is given up, so Update and
    // the clash show for the user. The version stays in `autoDone`: it isn't tried by itself again.
    const givesUp = dispatches && auto;
    const lands = auto || unasked ? applies : null;
    const key = `wanted:${label}`;
    const drop = async () => {
      await this.saveIntent((intent) => {
        intent.wanted = intent.wanted.filter((entry) => !sameWanted(entry, tried));
      });
      void this.refresh();
    };
    const tryOnce = async () => {
      if (this.state.merging) return;
      if (auto && !this.autoUpdateOn()) return;
      let approved: string | null | undefined;
      if (lands) {
        const to = await lands().catch(() => null);
        approved = to;
        const restart = to ? await this.disrupts(to).catch(() => true) : true;
        const moment = await this.autoMoment(key, restart, label);
        if (auto && !this.automaticAllowed(tried)) return;
        if (!moment) return;
        this.options.log("app-source.auto-update", { what: label, restart, moment });
      } else if (!(await this.autoMoment(key, null, label))) {
        return;
      }
      const result = await run(approved);
      this.options.log("app-source.wanted-applied", {
        what: label,
        ok: result.ok,
        ...(result.ok ? {} : { error: result.error }),
      });
      // Automatic updates were turned off while it ran: stopped, not failed (the switch already dropped the entry).
      if (!result.ok && auto && !this.automaticAllowed(tried)) return;
      if (result.ok) {
        this.auto.forget(key);
      } else if (RETRYABLE.has(result.reason ?? "unexpected")) {
        const { failures, inMs } = this.auto.retry(key);
        if (givesUp && failures >= AUTO_SHOWN_AFTER_FAILURES) {
          this.auto.forget(key);
          if (tried.kind === "version") this.options.onUpdateFailed?.(tried.version, "gave_up");
          this.options.log("app-source.auto-merge-given-up", { what: label, failures });
          await drop();
          return;
        }
        this.options.log("app-source.wanted-retry", { what: label, failures, inMs });
      } else {
        this.auto.forget(key);
        if (tried.kind === "version") this.options.onUpdateFailed?.(tried.version, updateFailureCause(result.reason));
        // Refused for good: that entry goes, and only it (one asked for since stays).
        await drop();
      }
    };
    return { key, run: tryOnce };
  }

  private versionNeedsTask(entry: Extract<Wanted, { kind: "version" }>) {
    if (this.versionConflicts?.why !== "unsure" || this.waitingOnOther(entry.version)) return false;
    const update = this.updates.get(entry.version) ?? null;
    const waited = savedAgeMs(entry.at) >= MERGE_WAIT_MS;
    if (entry.from && !update?.result && !waited) return false;
    if (update?.result && this.resultUnusable !== update.result.sha && !waited) return false;
    return true;
  }

  /**
   * `to` went in: it retires what it holds and nothing else, each entry compared as it was read. Its draft, and every
   * version entry whose version `to` contains; a newer version asked for while it went in stays wanted.
   */
  private async noteArrived(entry: Wanted | undefined, to: string) {
    const cwd = this.options.stellaAppDir;
    const held: Wanted[] = [];
    for (const other of (await this.loadIntent()).wanted) {
      if (other.kind === "version" && (await isAncestor(cwd, other.version, to))) held.push(other);
    }
    await this.saveIntent((intent) => {
      if (entry?.kind === "version") {
        intent.arrived = { sha: to, version: entry.version, from: entry.from?.device ?? null, at: Date.now() };
      }
      intent.wanted = intent.wanted.filter(
        (other) =>
          !held.some((done) => sameWanted(done, other)) &&
          !(entry?.kind === "draft" && other.kind === "draft" && other.name === entry.name),
      );
    });
  }

  private async noteVersionIn(cwd: string, to: string) {
    const version = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`])).stdout.trim();
    if (!version || !(await isAncestor(cwd, version, to))) return;
    await this.noteArrived({ kind: "version", version, from: null, at: Date.now() }, to);
  }

  /**
   * For the anonymous update counts: the published version offered here as last read, and why it hasn't gone in yet
   * (from a fixed list). Null while none is offered (none newer, a developer checkout, or not read yet).
   */
  updateWait(): { version: string; cause: UpdateWaitCause } | null {
    const version = this.offeredVersion;
    if (!version || !this.options.installed || this.disposed) return null;
    const intent = this.intent;
    const wanted = intent ? pendingVersion(intent) : null;
    const asked = wanted?.version === version ? wanted : null;
    const offer = this.state.waiting.find(
      (entry): entry is Extract<AppSourceWaiting, { kind: "version" }> =>
        entry.kind === "version" && entry.key === `version:${version}`,
    );
    const cause = ((): UpdateWaitCause => {
      if (!asked && !this.autoUpdateOn()) return "auto_off";
      const label = `version:${version.slice(0, 12)}`;
      if (this.auto.failures(`version:${version}`) > 0 || this.auto.failures(`wanted:${label}`) > 0) return "retrying";
      if (this.state.merging?.from === "upstream" || asked?.task || offer?.byItself || offer?.conflicts) return "merge";
      if (this.offeredPhase === "merge" || this.offeredPhase === "preparing") return this.offeredPhase;
      if (asked || offer?.draft || (this.offeredPhase === "ready" && !intent?.autoDone.includes(version))) {
        return "quiet_moment";
      }
      return "other";
    })();
    return { version, cause };
  }

  /**
   * No apply is in flight or left unsettled here (HEAD may hold a move that is still checked, and put back if it
   * fails): what HEAD holds now is what this computer runs and keeps. For the anonymous update counts.
   */
  updateSettled(): boolean {
    const journal = this.applyJournal;
    // Undefined: not read yet (a move a crash left may still be put back at launch).
    return (
      !this.disposed &&
      !this.handoverPending &&
      !this.busy &&
      this.depsOwed !== true &&
      (journal === null || journal?.phase === "kept")
    );
  }

  /** The published version offered here, taken by itself while automatic updates are on and nothing else is wanted. */
  private versionCandidate(): AutoCandidate | null {
    const version = this.autoVersion;
    if (!version || !this.autoOffer(version)) return null;
    const intent = this.intent;
    if (!intent || !this.autoUpdateOn() || intent.wanted.length > 0 || intent.autoDone.includes(version)) return null;
    return {
      key: `version:${version}`,
      // An attempt that throws is a temporary failure like any other: retried with backoff, never left blocking.
      run: () =>
        this.attemptAutoUpdate(version)
          .catch((error: unknown) =>
            this.settleAuto(version, { ok: false, reason: "unexpected", error: errorMessage(error) }),
          )
          .catch((error: unknown) =>
            this.options.log("app-source.auto-update-failed", { message: errorMessage(error) }),
          ),
    };
  }

  /** An automatic update will start merging `version` by itself (see `versionCandidate`), and hasn't given up on it. */
  private autoMergesSoon(version: string | null, intent: UpdateIntent) {
    return (
      version !== null &&
      version === this.autoVersion &&
      this.autoUpdateOn() &&
      intent.wanted.length === 0 &&
      !intent.autoDone.includes(version) &&
      this.auto.failures(`version:${version}`) < AUTO_SHOWN_AFTER_FAILURES
    );
  }

  private autoOffer(version: string) {
    const offer = this.state.waiting.find(
      (entry): entry is Extract<AppSourceWaiting, { kind: "version" }> =>
        entry.kind === "version" && entry.key === `version:${version}`,
    );
    return offer && !offer.adding ? offer : null;
  }

  /** Claimed by `auto` before it starts: a refresh landing while this try is judged starts no second one (#74). */
  private async attemptAutoUpdate(version: string) {
    const offer = this.autoOffer(version);
    if (this.busy || this.state.merging || this.autoVersion !== version || !offer) return;
    const cwd = this.options.stellaAppDir;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    // What Update would take: the version, or a merge of it made elsewhere (`updateTarget`), prepared under its tip.
    const target = offer.draft ? null : await this.updateTarget(cwd, head, version);
    const record = target ? await this.preparer.peek(head, target.tip) : null;
    // Not prepared yet (or its preparation keeps failing): judged again once it is.
    if (!offer.draft && !record) return;
    // A merge made elsewhere that can't go in as prepared is never merged again from here unasked.
    if (target && target.ref !== UPSTREAM_REF && !installsItself(record)) return;
    await this.takeAutoUpdate(version, offer, record);
  }

  /** The try goes ahead (settleAuto then ends it), or waits for a better moment. */
  private async takeAutoUpdate(
    version: string,
    offer: Extract<AppSourceWaiting, { kind: "version" }>,
    record: PreparedUpdate | null,
  ) {
    const entry: Wanted = { kind: "version", version, from: null, at: Date.now(), auto: true };
    if (installsItself(record)) {
      const key = `version:${version}`;
      const restart = await this.disrupts(record.to).catch(() => null);
      let moment: Moment | null = null;
      if (restart === null) this.auto.wait(key, AUTO_UPDATE_POLL_MS);
      else moment = await this.autoMoment(key, restart, `version:${version.slice(0, 12)}`);
      // Turned off while the moment was judged (that can wait on a reply): this try ends here, nothing counted.
      if (!this.autoUpdateOn() || !moment) return;
      this.options.log("app-source.auto-update", { version: version.slice(0, 12), restart, moment });
      this.publish({
        ...this.state,
        waiting: this.state.waiting.map((other) => (other.key === key ? { ...other, adding: true } : other)),
      });
      const approved = record.to;
      // Saved first: if this try ends Stella before settleAuto runs, the next start counts it as done.
      await this.saveIntent((intent) => {
        intent.autoTaking = version;
      });
      const result = await this.exclusive((cwd) => this.takeUpstream(cwd, version, { wanted: entry, approved }));
      this.options.log("app-source.auto-update-done", {
        version: version.slice(0, 12),
        ok: result.ok,
        ...(result.ok ? { background: result.background === true } : { reason: result.reason, error: result.error }),
      });
      await this.settleAuto(version, result);
      return;
    }
    if (!this.autoUpdateOn()) return;
    this.options.log("app-source.auto-merge", { version: version.slice(0, 12), draft: offer.draft ?? null });
    if (offer.draft) {
      const saved = await this.want(entry).catch(() => "unsaved" as const);
      await this.settleAuto(
        version,
        saved === "saved" ? { ok: true } : { ok: false, reason: "in-progress", error: "Another update was wanted meanwhile." },
      );
      void this.refresh();
      return;
    }
    const result = await this.exclusive((cwd) => this.startUpstream(cwd, true));
    this.options.log("app-source.auto-merge-started", {
      version: version.slice(0, 12),
      ok: result.ok,
      ...(result.ok ? { background: result.background === true } : { reason: result.reason, error: result.error }),
    });
    await this.settleAuto(version, result);
  }

  /**
   * Records how an automatic update of `version` ended. Only a real outcome (it went in, went to a merge task, or was
   * refused for good) marks it done, on disk; a temporary failure is tried again with backoff.
   */
  private async settleAuto(version: string, result: AppSourceActionResult) {
    if (this.disposed) {
      // This generation was swapped out (kept, taken back, or an emergency relaunch is under way): the generation or
      // start that follows finds `autoTaking` saved and settles it. Settling here would clear it on a failure that only
      // looks temporary from a torn-down generation, and Stella would take the same broken update again.
      return;
    }
    const key = `version:${version}`;
    const stopped = !this.autoUpdateOn() && (!result.ok || result.background === true);
    // Stopped by the switch, failed while it went off, or only handed to a merge task whose entry the switch then
    // dropped: neither done nor a failure. Taken up afresh once automatic updates are on again.
    if (stopped) this.options.log("app-source.auto-update-stopped", { version: version.slice(0, 12), at: "settle" });
    if (stopped || (!result.ok && RETRYABLE.has(result.reason ?? "unexpected"))) {
      if (!stopped) {
        const { failures, inMs } = this.auto.retry(key);
        this.options.log("app-source.auto-update-retry", { version: version.slice(0, 12), failures, inMs });
      }
      if (this.intent?.autoTaking === version) {
        await this.saveIntent((intent) => {
          if (intent.autoTaking === version) intent.autoTaking = null;
        });
      }
    } else {
      this.auto.forget(key);
      if (!result.ok) this.options.onUpdateFailed?.(version, updateFailureCause(result.reason));
      await this.saveIntent((intent) => {
        intent.autoDone = [...intent.autoDone.filter((done) => done !== version), version];
        if (intent.autoTaking === version) intent.autoTaking = null;
        if (intent.autoCutShort?.version === version) intent.autoCutShort = null;
      });
    }
    // A failure can end `byItself` (given up, or failed too often): the next state shows Update for the user.
    if (!result.ok || stopped) void this.refresh();
  }

  /**
   * A merge task started for an Update asked for here (or on the account) ended without a draft that can go in: its
   * entry goes, so Update and the clash show again for the user to retry, rather than "adding" with nothing at work.
   * Only the entry that task was started for: one asked for after it started, or for another version, stays.
   */
  private async releaseEndedTask(record: MergeRecord) {
    let released: string | null = null;
    const saved = await this.saveIntent((intent) => {
      const kept = intent.wanted.filter((entry) => {
        const ended =
          entry.kind === "version" &&
          entry.task === true &&
          !entry.auto &&
          mergeDraftName(entry.version) === record.draft &&
          entry.at <= record.since;
        if (ended) released = entry.version;
        return !ended;
      });
      if (kept.length === intent.wanted.length) return false;
      intent.wanted = kept;
    });
    if (saved && released) {
      this.options.log("app-source.merge-task-ended", { draft: record.draft, version: (released as string).slice(0, 12) });
    }
    return saved;
  }

  /**
   * An Update entry that had its merge task (`task`) but has no merge record, draft branch or draft folder left (a
   * crash between retiring one and releasing the other, on a desktop before this was ordered): released like an ended
   * task, so Update shows again instead of "adding" with nothing at work.
   */
  private async releaseOrphanTasks(cwd: string, worktreeBranches: Set<string | null>, knownRefs?: Map<string, KnownRef>) {
    const orphans: string[] = [];
    for (const entry of this.intent?.wanted ?? []) {
      if (entry.kind !== "version" || entry.task !== true || entry.auto) continue;
      const ref = `${DRAFT_REF_PREFIX}${mergeDraftName(entry.version)}`;
      if (worktreeBranches.has(ref)) continue;
      const exists = knownRefs
        ? knownRefs.has(ref)
        : (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).code === 0;
      if (!exists) orphans.push(entry.version);
    }
    if (orphans.length === 0 || (await this.mergeRecord(cwd))) return;
    const saved = await this.saveIntent((intent) => {
      const kept = intent.wanted.filter(
        (entry) => !(entry.kind === "version" && entry.task === true && !entry.auto && orphans.includes(entry.version)),
      );
      if (kept.length === intent.wanted.length) return false;
      intent.wanted = kept;
    });
    if (saved) this.options.log("app-source.merge-task-orphan-released", { versions: orphans.map((v) => v.slice(0, 12)) });
  }

  private async dropAutoWanted() {
    if (!(await this.loadIntent()).wanted.some((entry) => entry.kind === "version" && entry.auto)) return true;
    const saved = await this.saveIntent((intent) => {
      intent.wanted = intent.wanted.filter((entry) => !(entry.kind === "version" && entry.auto));
    });
    if (saved) this.options.log("app-source.auto-merge-dropped", {});
    return saved;
  }

  /**
   * Automatic updates are the account's choice: every computer on it follows the same switch. Signed out, this
   * computer keeps its own; signed in, it keeps the account's last value so it holds while offline.
   */
  async setAutoUpdate(on: boolean): Promise<AppSourceActionResult> {
    if (!this.options.installed) {
      return { ok: false, error: checkoutRefusal().message, reason: "unavailable" };
    }
    // Off holds from the moment it is asked for, before the account or the disk has it: an automatic try judged
    // meanwhile stops at its next step rather than going in after the user said no.
    if (!on) {
      this.autoUpdateTurningOff += 1;
    }
    let ok = false;
    const run = this.autoUpdateWrites.then(async (): Promise<AppSourceActionResult> => {
      const baseUrl = this.backendUrl();
      let savedToAccount = false;
      if (baseUrl && this.options.hasConnectedAccount()) {
        try {
          await this.backendClient(baseUrl).call("appSource.setAutoUpdate", { on });
          this.accountAutoUpdate = on;
          savedToAccount = true;
        } catch (error) {
          // A backend from before the switch was the account's keeps it on this computer, as before.
          const older =
            error instanceof BackendRequestError &&
            error.code === "NOT_FOUND" &&
            error.message.startsWith("Unknown function");
          if (!older) {
            this.options.log("app-source.auto-update-set-failed", { message: errorMessage(error) });
            return { ok: false, error: errorMessage(error), reason: "unexpected", detail: errorMessage(error) };
          }
        }
      }
      const savedLocally = await this.followAutoUpdate(on);
      if (!savedToAccount && !savedLocally) {
        return { ok: false, error: "Could not save automatic update preference.", reason: "unexpected" };
      }
      this.options.log("app-source.auto-update-set", { on, account: savedToAccount });
      ok = true;
      return { ok: true };
    });
    this.autoUpdateWrites = run.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await run;
    } finally {
      if (!on) {
        this.autoUpdateTurningOff -= 1;
        // Not saved: automatic updates stay as they were, and what they were doing is judged again.
        if (!ok) void this.refresh();
      }
    }
  }

  private autoUpdateOn() {
    if (this.autoUpdateTurningOff > 0) return false;
    return this.accountAutoUpdate ?? this.intent?.autoUpdate ?? true;
  }

  /**
   * Whether a try may still go ahead for `entry`: anything that isn't an automatic update may; an automatic one only
   * while automatic updates are on, or once its version was asked for since (Update pressed here or on the account).
   */
  private automaticAllowed(entry: Wanted | undefined, intent = this.intent) {
    if (!entry || entry.kind !== "version" || !entry.auto) return true;
    if (this.autoUpdateOn()) return true;
    return Boolean(
      intent?.wanted.some((other) => other.kind === "version" && other.version === entry.version && !other.auto),
    );
  }

  /** Keeps this computer's copy of the switch and stops what automatic updates had started once it is off. */
  private async followAutoUpdate(on: boolean): Promise<boolean> {
    const saved = await this.saveIntent((intent) => {
      if (intent.autoUpdate === on) return false;
      intent.autoUpdate = on;
    });
    if (!saved && this.accountAutoUpdate === null) return false;
    if (!on) {
      // What automatic updates had under way stops, and isn't done: once they are back on, it is taken up again.
      await this.saveIntent((intent) => {
        const stopped = intent.wanted.flatMap((entry) => (entry.kind === "version" && entry.auto ? [entry.version] : []));
        if (stopped.length === 0) return false;
        intent.wanted = intent.wanted.filter((entry) => !(entry.kind === "version" && entry.auto));
        intent.autoDone = intent.autoDone.filter((version) => !stopped.includes(version));
      });
    }
    this.publish({ ...this.state, autoUpdate: this.autoUpdateOn() });
    void this.refresh();
    return saved;
  }

  private onAccountAutoUpdate(value: boolean | null) {
    const before = this.accountAutoUpdate;
    this.accountAutoUpdate = value;
    if (value !== null) {
      if (value !== before) void this.followAutoUpdate(value);
      return;
    }
    // Nobody on the account has chosen yet. A computer whose user turned automatic updates off before they were
    // the account's carries that choice to the account once; an untouched default is no choice and isn't sent.
    if (this.autoUpdateSeeded) return;
    this.autoUpdateSeeded = true;
    void this.loadIntent()
      .then((intent) => (intent.autoUpdate === false ? this.setAutoUpdate(false) : null))
      .catch((error: unknown) =>
        this.options.log("app-source.auto-update-seed-failed", { message: errorMessage(error) }),
      );
  }

  /** The account's own Stella, brought in on the automatic-update rule (`attemptAccountChange`). */
  private accountCandidate(): AutoCandidate | null {
    const change = this.accountChange;
    if (!change) return null;
    // Done once it went in, went to a merge task, or was refused for good: a merge task or a newer change starts the
    // next try.
    const key = `account:${change.head}:${change.tip}`;
    return { key, run: () => this.attemptAccountChange(change, key) };
  }

  /**
   * Brings in the account's Stella on the automatic-update rule: a change that only swaps the interface after a
   * quiet moment, one that restarts or reloads Stella only while no Stella window is in front. A merge that needs
   * a task starts at once (it changes nothing here until its result goes in, on the same rule).
   */
  private async attemptAccountChange(change: NonNullable<AppSourceService["accountChange"]>, key: string) {
    const current = this.accountChange;
    if (current?.tip !== change.tip || current.head !== change.head) return;
    if (this.busy || this.state.merging) return;
    const record = await this.preparer.peek(change.head, change.tip);
    const installs = installsItself(record);
    let restart: boolean | null = null;
    let moment: Moment | null = null;
    if (installs) {
      restart = await this.disrupts(record.to).catch(() => true);
      moment = await this.autoMoment(key, restart, `account:${change.tip.slice(0, 12)}`);
      if (!moment) return;
    }
    this.options.log("app-source.account-change", {
      tip: change.tip.slice(0, 12),
      ...(installs ? { restart, moment } : { merge: true }),
    });
    // What was judged above goes in, or (not installing itself) only a merge task starts: never anything else.
    const approved = installs ? record.to : false;
    const result = await this.exclusive((cwd) => this.takeAccount(cwd, change, approved));
    if (!result.ok && RETRYABLE.has(result.reason ?? "unexpected")) {
      const { failures, inMs } = this.auto.retry(key);
      this.options.log("app-source.account-change-retry", { tip: change.tip.slice(0, 12), failures, inMs });
    } else {
      this.auto.finish(key);
    }
    this.options.log("app-source.account-change-done", {
      tip: change.tip.slice(0, 12),
      ok: result.ok,
      ...(result.ok ? { background: result.background === true } : { reason: result.reason, error: result.error }),
    });
  }

  /**
   * The arrival is the change it names, not the commit that brought it in: several changes made while this computer
   * was away come in one move (or one merge), and Undo on the arrival takes back the named one and nothing else.
   */
  /** True once the arrival is saved on disk. */
  /** Saves `change.named` (already seen to be in what went in) as what arrived. True once it is on disk. */
  private async noteChangeArrived(change: { named: string; summary: string; device: string }) {
    return await this.saveIntent((intent) => {
      intent.arrived = { sha: change.named, from: change.device || null, change: change.summary, at: Date.now() };
    });
  }

  private async mergeChangeFile(cwd: string, draft: string) {
    return path.join(await this.commonDir(cwd), MERGE_CHANGES_DIR, draft);
  }

  /** Keeps the change a merge task brings with that task (and drops ones left behind by tasks long gone). */
  private async saveMergedChange(cwd: string, draft: string, change: MergedChange) {
    const file = await this.mergeChangeFile(cwd, draft);
    const dir = path.dirname(file);
    await fs.mkdir(dir, { recursive: true });
    const staging = `${file}.${process.pid}.tmp`;
    await fs.writeFile(staging, JSON.stringify({ ...change, at: Date.now() }));
    await fs.rename(staging, file);
    for (const entry of await fs.readdir(dir).catch(() => [] as string[])) {
      const other = path.join(dir, entry);
      const stat = await fs.stat(other).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > MERGE_CHANGE_KEEP_MS) await fs.rm(other, { force: true });
    }
  }

  /**
   * The change a merge task saved for its draft, or null when it saved none. Only a missing file is "none": any other
   * read failure is thrown, as temporary, so the draft isn't taken (or retired) without it.
   */
  private async readMergedChange(cwd: string, draft: string): Promise<MergedChange | null> {
    const file = await this.mergeChangeFile(cwd, draft);
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      this.options.log("app-source.merged-change-unreadable", { draft, message: errorMessage(error) });
      throw new PlainFailure("not-ready", "Couldn't read what that merge brings. It's tried again shortly.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const change = validMergedChange(parsed);
    // Written whole by a rename, so this is a file that will never read differently: no change is named for it.
    if (!change) this.options.log("app-source.merged-change-invalid", { draft });
    return change;
  }

  /**
   * Another computer's change went in as `to` (directly, or as a merge task's draft): it is what arrived, named by its
   * own commit, once `to` is seen to hold both it and the fork tip it came with. Without that proof nothing is recorded
   * (an Undo of a merge would take back more than the change). True once that is settled on disk.
   */
  private async noteNamedChange(cwd: string, to: string, change: MergedChange) {
    // Only git's own yes or no decides; a failed check throws, so the receipt (and its journal) stays to be tried again.
    const holds = (await isAncestorStrict(cwd, change.named, to)) && (await isAncestorStrict(cwd, change.tip, to));
    // Where the change began goes on disk before the arrival names it, so its Undo never takes back a different range.
    const based = holds && change.base ? await this.writeChangeBase(cwd, change.named, change.base) : false;
    if (holds && !(await this.noteChangeArrived(change))) return false;
    this.options.log("app-source.named-change-arrived", {
      named: change.named.slice(0, 12),
      to: to.slice(0, 12),
      recorded: holds,
      ...(change.base ? { base: change.base.slice(0, 12), based } : {}),
    });
    return true;
  }

  /**
   * Writes what a kept apply records (`Receipt`), in an order a crash can't break: the change that arrived first, and
   * only once that is on disk the merge task's saved change and then the draft branch (at the commit taken) with its
   * agent. Each step is safe to run again, so it is replayed until it finishes. True once everything is written.
   */
  private async settleReceipt(cwd: string, from: string, to: string, receipt: Receipt | undefined) {
    if (!receipt) return true;
    try {
      // The journal holds the named change itself: nothing here depends on reading the merge task's file.
      if (receipt.change && !(await this.noteNamedChange(cwd, to, receipt.change))) return false;
      const { draft, draftTip } = receipt;
      if (draft && draftTip) {
        // Recorded (or nothing to record): the task's own copy goes. A failure to delete it throws, tried again.
        if (isRemoteMergeDraft(draft)) await fs.rm(await this.mergeChangeFile(cwd, draft), { force: true });
        const agentId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, draft);
        // Only the commit that went in retires the branch: one that moved on meanwhile stays, with its agent, as a
        // draft still to take.
        const dropped = await this.dropDraftBranch(cwd, draft, draftTip);
        if (!isStellaDraft(draft)) await this.rememberAgent(cwd, draft, to, dropped, from);
        else if (agentId) await this.writeChange(cwd, to, agentId, false);
      }
      return true;
    } catch (error) {
      this.options.log("app-source.receipt-failed", { to: to.slice(0, 12), message: errorMessage(error) });
      return false;
    }
  }

  private async draftTip(name: string) {
    const cwd = this.options.stellaAppDir;
    return (
      (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${DRAFT_REF_PREFIX}${name}^{commit}`])).stdout.trim() ||
      null
    );
  }

  private async preparedTo(version: string) {
    const cwd = this.options.stellaAppDir;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const target = await this.updateTarget(cwd, head, version);
    return (await this.preparer.peek(head, target.tip))?.to ?? null;
  }

  private async disrupts(to: string) {
    const cwd = this.options.stellaAppDir;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const key = `${head}:${to}`;
    const known = this.disruptions.get(key);
    if (known !== undefined) return known;
    const paths = (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", head, to]))
      .split("\0")
      .filter(Boolean);
    const cls = await classifyChangeSet(cwd, head, to, paths, undefined, { canonical: true });
    const restart =
      cls.mode === "restart" ||
      restartsRuntime(paths) ||
      reloadsWindow(paths);
    if (!(cls.mode === "restart" && cls.transient)) {
      this.disruptions.set(key, restart);
    }
    return restart;
  }

  private stellaInFront() {
    return this.options.stellaFocused ? this.options.stellaFocused() : !this.options.isUserAway?.();
  }

  /**
   * Whether a Stella window in front is left alone: nobody touched a keyboard or mouse anywhere on this computer for
   * AWAY_IDLE_MS. Without a system-wide reading, no input to Stella's own window for the longer AWAY_OWN_QUIET_MS.
   */
  private async leftAlone(): Promise<{ alone: boolean; detail: string }> {
    const system = (await this.options.systemIdle?.read().catch(() => null)) ?? null;
    if (system) {
      const alone = system.ms >= AWAY_IDLE_MS;
      return {
        alone,
        detail: `A Stella window is in front; last keyboard or mouse input anywhere ${system.ms < 10_000 ? "under 10 s" : spokenMs(system.ms)} ago (${system.source}), ${alone ? "left alone" : `waits for ${spokenMs(AWAY_IDLE_MS)} without any`}.`,
      };
    }
    const own = (await this.options.userQuietFor?.().catch(() => null)) ?? null;
    const alone = own !== null && own >= AWAY_OWN_QUIET_MS;
    return {
      alone,
      detail: `A Stella window is in front and this computer gives no system-wide idle time; last input to Stella ${own === null ? "unknown" : `${spokenMs(own)} ago`}, ${alone ? "left alone" : `waits for ${spokenMs(AWAY_OWN_QUIET_MS)} without any`}.`,
    };
  }

  /**
   * The automatic-update rule: never during a recording, live session, open dialog or reply; any time no Stella window
   * is in front; with one in front, a change that restarts or reloads Stella only once it is left alone (`leftAlone`),
   * any other after a quiet moment.
   */
  private async judgeMoment(restart: boolean): Promise<MomentJudgement> {
    const activity = await this.activeHostActivityReason();
    if (activity) return { moment: null, waitingOn: "activity", detail: activity };
    if (await this.options.replying?.().catch(() => true)) {
      return { moment: null, waitingOn: "reply", detail: "A reply is arriving." };
    }
    if (!this.stellaInFront()) return { moment: this.options.isUserAway?.() ? "away" : "unfocused" };
    if (restart) {
      const alone = await this.leftAlone();
      return alone.alone
        ? { moment: "idle", detail: alone.detail }
        : { moment: null, waitingOn: "in-use", detail: alone.detail };
    }
    if (this.busy) return { moment: null, waitingOn: "busy", detail: "Another update action is running." };
    const quiet = (await this.options.userQuietFor?.().catch(() => 0)) ?? Infinity;
    return quiet >= AUTO_APPLY_QUIET_MS
      ? { moment: "quiet" }
      : { moment: null, waitingOn: "typing", detail: `Input to Stella ${Math.round(quiet)} ms ago.` };
  }

  /** `judgeMoment`, saying in the log what `what` waits on: when that changes, and again while it lasts. */
  private async quietMoment(restart: boolean, what: string): Promise<Moment | null> {
    const judged = await this.judgeMoment(restart);
    const now = Date.now();
    const was = this.waits.get(what);
    if (judged.moment !== null) {
      if (was) {
        this.waits.delete(what);
        this.options.log("app-source.update-wait-over", {
          what,
          waitedOn: was.on,
          waitedMs: now - was.since,
          moment: judged.moment,
          ...(judged.detail ? { detail: judged.detail } : {}),
        });
      }
      return judged.moment;
    }
    if (was?.on === judged.waitingOn && now - was.loggedAt < WAIT_LOG_REPEAT_MS) return null;
    if (this.waits.size > 32 && !was) this.waits.clear();
    this.waits.set(what, { on: judged.waitingOn, since: was?.since ?? now, loggedAt: now });
    this.options.log("app-source.update-waiting", {
      what,
      restart,
      waitingOn: judged.waitingOn,
      detail: judged.detail,
      ...(was ? { waitingMs: now - was.since } : {}),
    });
    return null;
  }

  /**
   * `checked` is the draft tip an automatic moment was judged on (left out: asked for here): that commit goes in, or
   * nothing does, and only if the moment still holds when the checkout moves.
   */
  private applyDraftFor(name: string, entry: Wanted, checked?: string | null) {
    return this.exclusive((cwd) =>
      this.takeDraft(
        cwd,
        name,
        (to) => this.noteArrived(entry, to),
        checked ?? undefined,
        checked === undefined ? undefined : "moment",
        entry,
      ),
    );
  }

  /**
   * Takes exactly `version`, the published version that was checked (a wanted entry's pinned one, or the tip read when
   * Update was pressed), never the published ref as it is now: a fetch may move that on meanwhile. It must still be on
   * the published line. `approved` is what an automatic moment was judged on (see `TakeSource.approved`). `saved`
   * means `wanted` is the entry as saved, which the task's entry then replaces only while it is still pending.
   */
  private async takeUpstream(
    cwd: string,
    version: string,
    options: { wanted?: VersionWanted; saved?: boolean; approved?: TakeSource["approved"] } = {},
  ) {
    if (!this.upstreamTracked) throw new PlainFailure("nothing", "No update is available.");
    const published = await git(cwd, ["rev-parse", "--verify", `${UPSTREAM_REF}^{commit}`]);
    if (!(await isAncestor(cwd, version, published))) {
      throw new PlainFailure("nothing", "That version of Stella is no longer published.");
    }
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const target = await this.updateTarget(cwd, head, version);
    const entry: VersionWanted = options.wanted ?? { kind: "version", version, from: null, at: Date.now() };
    return await this.take(cwd, {
      kind: "upstream",
      ref: target.ref,
      tip: target.tip,
      version,
      approved: options.approved,
      // Judged for an automatic moment: judged again right before the checkout moves.
      ...(options.approved !== undefined && options.approved !== false ? { recheck: "moment" as const } : {}),
      emptyMessage: "No update is available.",
      subject: `Merge the published Stella update ${version.slice(0, 12)}`,
      trustIdenticalTree: true,
      brief: upstreamMergeBrief,
      pendingDraft: mergeDraftName(version),
      pendingDraftExists: false,
      settle: (to: string) => this.noteArrived(entry, to),
      wanted: { ...entry, task: true },
      ...(options.saved && options.wanted ? { wantedFrom: options.wanted } : {}),
    });
  }

  private recentLog(cwd: string) {
    return git(cwd, [
      "log",
      "--first-parent",
      `-n${RECENT_COUNT * 4}`,
      "--format=%H%x00%s%x00%ct%x00%T%x00%P",
      "HEAD",
    ]);
  }

  private async resolveHeadLogPath(cwd: string): Promise<string | null> {
    if (this.headLogPath !== null) return this.headLogPath;
    if (this.gitDirs?.gitDir) {
      this.headLogPath = path.join(this.gitDirs.gitDir, "logs", "HEAD");
      return this.headLogPath;
    }
    const file = await gitRaw(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "logs/HEAD",
    ]);
    if (file.code !== 0) return null;
    this.headLogPath = file.stdout.trim();
    return this.headLogPath;
  }

  /**
   * Every commit HEAD moved to, with where it moved from and when (the most
   * recent such move). Read from HEAD's reflog file, which keeps the old
   * value that `git reflog`'s formats leave out.
   */
  private async headMoves(cwd: string, knownStatKey?: string): Promise<Map<string, HeadMove>> {
    const logPath = await this.resolveHeadLogPath(cwd);
    if (!logPath) return new Map<string, HeadMove>();
    const statKey = knownStatKey ?? (await statSignature(logPath));
    const cacheKey = `${logPath}\0${statKey}`;
    if (this.headMovesCache?.key === cacheKey) return this.headMovesCache.moves;
    const moves = new Map<string, HeadMove>();
    if (statKey !== "missing") {
      const text = await fs.readFile(logPath, "utf8").catch(() => "");
      for (const line of text.split("\n")) {
        // `<old> <new> <name> <<email>> <unix time> <zone>\t<message>`
        const match = /^([0-9a-f]+) ([0-9a-f]+) .* (\d+) [-+]\d{4}$/.exec(
          line.split("\t")[0] ?? "",
        );
        if (match) {
          moves.set(match[2]!, { from: match[1]!, at: Number(match[3]) * 1000 });
        }
      }
    }
    this.headMovesCache = { key: cacheKey, moves };
    return moves;
  }

  private async publishedSet(cwd: string, upstreamTip: string): Promise<{ set: Set<string>; ok: boolean }> {
    if (!upstreamTip) return { set: new Set<string>(), ok: true };
    if (this.publishedSetCache?.tip === upstreamTip) return { set: this.publishedSetCache.set, ok: true };
    const res = await gitRaw(cwd, ["rev-list", "-n", "5000", upstreamTip]);
    if (res.code !== 0) return { set: new Set<string>(), ok: false };
    const set = new Set(res.stdout.split("\n").filter(Boolean));
    this.publishedSetCache = { tip: upstreamTip, set };
    return { set, ok: true };
  }

  private async readRecentCached(cwd: string, head: string, knownUpstreamTip?: string): Promise<RecentRow[]> {
    const [common, logPath, upstreamTip] = await Promise.all([
      this.commonDir(cwd),
      this.resolveHeadLogPath(cwd),
      knownUpstreamTip !== undefined
        ? Promise.resolve(knownUpstreamTip)
        : gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`]).then((r) => r.stdout.trim()),
    ]);
    const [logSig, commitsSig, basesSig] = await Promise.all([
      logPath ? statSignature(logPath) : Promise.resolve("missing"),
      statSignature(path.join(common, COMMIT_AGENTS_DIR)),
      statSignature(path.join(common, CHANGE_BASES_DIR)),
    ]);
    const cacheKey = `${head}\0${upstreamTip}\0${logSig}\0${commitsSig}\0${basesSig}\0${this.changeMetaVersion}`;
    if (this.recentCache?.key === cacheKey) return this.recentCache.rows;
    const [log, published, moves] = await Promise.all([
      this.recentLog(cwd),
      this.publishedSet(cwd, upstreamTip),
      this.headMoves(cwd, logSig),
    ]);
    const rows = await this.readRecent(cwd, log, published.set, moves);
    if (published.ok) this.recentCache = { key: cacheKey, rows };
    return rows;
  }

  private async readRecent(
    cwd: string,
    log: string,
    precomputedPublished?: Set<string>,
    precomputedMoves?: Map<string, HeadMove>,
  ): Promise<RecentRow[]> {
    const [published, moves] =
      precomputedPublished && precomputedMoves
        ? [precomputedPublished, precomputedMoves]
        : await Promise.all([
            gitRaw(cwd, ["rev-list", "-n", "5000", UPSTREAM_REF]).then((r) => new Set(r.stdout.split("\n").filter(Boolean))),
            this.headMoves(cwd),
          ]);
    const lines = log.split("\n").filter(Boolean).map((line) => line.split("\0"));
    const position = new Map(lines.map(([sha = ""], index) => [sha, index]));
    const rows: RecentRow[] = [];
    const unmoved = new WeakSet<RecentRow>();
    let arrival: number | undefined;
    let move: { last: number; row: RecentRow | null; from: string | null } | null = null;
    let exhausted = true;
    let within: number | null = null;
    const common = await this.commonDir(cwd);
    for (const [index, line] of lines.entries()) {
      const [sha = "", subject = "", seconds = "0", tree = "", parents = ""] = line;
      const [firstParent = "", ...others] = parents.split(" ").filter(Boolean);
      const moved = moves.get(sha);
      if (moved) {
        arrival = moved.at;
        const from = position.get(moved.from);
        move =
          from !== undefined
            ? { last: from > index ? from - 1 : index, row: null, from: null }
            : /^0+$/.test(moved.from) || !(await this.isAncestorCached(cwd, moved.from, sha).catch(() => false))
              ? { last: index, row: null, from: null }
              : { last: lines.length - 1, row: null, from: moved.from };
      } else if (move && index > move.last) {
        move = null;
      }
      // The earlier commits of a draft that went in as one (they are its row, and its Undo takes all of them back).
      if (within !== null && index < within) continue;
      within = null;
      const parentTree = lines[index + 1]?.[3];
      if (parentTree !== undefined && parentTree === tree) continue;
      const kind: AppSourceCommit["kind"] =
        subject.startsWith(REMOTE_MERGE_SUBJECT)
          ? "other-computer"
          : subject.startsWith(UPSTREAM_MERGE_SUBJECT) ||
              published.has(sha) ||
              others.some((parent) => published.has(parent))
            ? "version"
            : "change";
      const previous = rows.at(-1);
      // A version (or a merge from another computer) that came in with one move is one row. A change is always its
      // own row with its own parent as base, even when several came in with one move (made on another computer while
      // this one was away): Undo on it takes back exactly the change it names.
      const joins = move
        ? kind !== "change" && move.row?.commit.kind === kind
          ? move.row
          : null
        : kind === "version" &&
            previous?.commit.kind === "version" &&
            unmoved.has(previous)
          ? previous
          : null;
      if (joins) {
        joins.base = firstParent;
        continue;
      }
      if (rows.length >= RECENT_COUNT) {
        exhausted = false;
        break;
      }
      const change = await this.changeOf(cwd, sha);
      const row: RecentRow = {
        commit: {
          sha,
          subject,
          date: arrival ?? Number(seconds) * 1000,
          kind,
          ...(change
            ? { agentId: change.agentId, ...(change.undone ? { undone: true } : {}) }
            : {}),
        },
        base: firstParent,
      };
      let changeBase = change?.base;
      if (!changeBase && SHA_PATTERN.test(sha)) {
        const text = await fs.readFile(path.join(common, CHANGE_BASES_DIR, sha), "utf8").catch(() => "");
        const trimmed = text.trim();
        if (SHA_PATTERN.test(trimmed) && trimmed !== sha) changeBase = trimmed;
      }
      if (changeBase && changeBase !== firstParent && (await this.isAncestorCached(cwd, changeBase, sha).catch(() => false))) {
        row.base = changeBase;
        within = position.get(changeBase) ?? lines.length;
      }
      rows.push(row);
      if (move) move.row = row;
      else unmoved.add(row);
    }
    if (exhausted && move?.from && move.row && move.row.commit.kind !== "change") move.row.base = move.from;
    return rows;
  }

  private async mergedTree(cwd: string, onto: string, tip: string) {
    if (await isAncestor(cwd, tip, onto)) {
      return await git(cwd, ["rev-parse", `${onto}^{tree}`]);
    }
    if (await isAncestor(cwd, onto, tip)) {
      return await git(cwd, ["rev-parse", `${tip}^{tree}`]);
    }
    const merge = await gitRaw(cwd, [...BUILTIN_MERGE_CONFIG, "merge-tree", "--write-tree", onto, tip]);
    if (merge.code === 1) return null;
    if (merge.code !== 0) {
      throw new Error(merge.stderr.trim() || "Could not work out the merge.");
    }
    return merge.stdout.split("\n")[0]!.trim();
  }

  private async offerFrom(
    cwd: string,
    head: string,
    ref: string,
    published: string | null,
    knownRefs?: Map<string, KnownRef>,
  ): Promise<Offer | null> {
    const tipOf = async (name: string) =>
      knownRefs
        ? (knownRefs.get(name)?.sha ?? "")
        : (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`])).stdout.trim();
    const tip = await tipOf(ref);
    if (!tip || tip === head || (await this.isAncestorCached(cwd, tip, head))) return null;
    // The launcher went back from this version because it couldn't start here: not offered
    // or taken again until a newer one is published, as the launcher itself does, whether it
    // comes as the published version or inside the account's fork.
    if (await this.bringsReturnedFrom(cwd, head, ref, tip, knownRefs)) return null;
    const publishedTip = published ? await tipOf(published) : "";
    const fork = ref !== UPSTREAM_REF;
    const upstreamTip = fork && this.upstreamTracked ? await tipOf(UPSTREAM_REF) : "";
    const key = `${head}:${tip}:${publishedTip}:${upstreamTip}`;
    const known = this.offers.get(key);
    if (known) return known;
    const headTree = await git(cwd, ["rev-parse", `${head}^{tree}`]);
    const merged = await this.mergedTree(cwd, head, tip);
    let offer: Offer;
    if (merged === headTree) {
      // Only history to catch up with: taking it changes nothing here.
      offer = { tip, real: false, catchUp: true };
    } else if (
      fork &&
      !(await this.bringsChange(cwd, head, tip, upstreamTip || null)) &&
      (await this.bringsOnlyPublished(cwd, head, tip, upstreamTip, merged))
    ) {
      // The fork is ahead only by a published version (another computer took it): that comes as the version, on the
      // update rule, never as a change from the account.
      offer = { tip, real: false, catchUp: false };
    } else if (
      merged !== null &&
      publishedTip &&
      (await this.coveredBy(cwd, head, publishedTip, tip))
    ) {
      offer = { tip, real: false, catchUp: false };
    } else {
      offer = { tip, real: true, catchUp: false };
    }
    if (this.offers.size > 16) this.offers.clear();
    this.offers.set(key, offer);
    return offer;
  }

  /**
   * Whether taking `tip` (from `ref`) would bring back the published version the launcher went
   * back from (RETURNED_FROM_REF) because it couldn't start here. What decides is the published
   * baseline `tip` brings, not the ref it comes by: the upstream tip itself, or for the fork the
   * newest published version it holds. A fork whose own changes sit on that version is held
   * until it carries a later published version (or this install has the version by other means).
   */
  private async bringsReturnedFrom(
    cwd: string,
    head: string,
    ref: string,
    tip: string,
    knownRefs?: Map<string, KnownRef>,
  ) {
    const fled = knownRefs
      ? (knownRefs.get(RETURNED_FROM_REF)?.sha ?? "")
      : (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${RETURNED_FROM_REF}^{commit}`])).stdout.trim();
    if (!fled) return false;
    const upstream =
      ref === UPSTREAM_REF
        ? tip
        : this.upstreamTracked
          ? knownRefs
            ? (knownRefs.get(UPSTREAM_REF)?.sha ?? "")
            : (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`])).stdout.trim()
          : "";
    // Without the published history to tell versions from changes, anything the fork shares with
    // the version gone back from (and this install doesn't have) counts as that version.
    const baseline =
      ref === UPSTREAM_REF
        ? tip
        : (await gitRaw(cwd, ["merge-base", tip, upstream || fled])).stdout.trim();
    if (!baseline || (await this.isAncestorCached(cwd, baseline, head))) return false;
    return await this.isAncestorCached(cwd, baseline, fled);
  }

  /**
   * Whether all `tip` would change here is the published version it holds. Judged by what the trees become, not by
   * which commits are merges: two computers can resolve the same clash differently, and a merge-only difference is then
   * a real change. With the published version merging cleanly here, `tip` must give exactly the same tree. With it
   * clashing here, `tip` is that version merged by another computer only if HEAD is an ancestor of it (taken through
   * the version's own path, `mergedElsewhere`); against a HEAD with a merge of its own it is a real change.
   */
  private async bringsOnlyPublished(
    cwd: string,
    head: string,
    tip: string,
    upstreamTip: string,
    merged: string | null,
  ) {
    if (!upstreamTip) return false;
    const published = (await gitRaw(cwd, ["merge-base", tip, upstreamTip])).stdout.trim();
    if (!published || (await isAncestor(cwd, published, head))) return false;
    const withPublished = await this.mergedTree(cwd, head, published);
    if (withPublished === null) return await isAncestor(cwd, head, tip);
    return merged !== null && withPublished === merged;
  }

  private async bringsChange(
    cwd: string,
    head: string,
    tip: string,
    published: string | null,
  ) {
    const found = await git(cwd, [
      "rev-list",
      "--no-merges",
      "--max-count=1",
      tip,
      `^${head}`,
      ...(published ? [`^${published}`] : []),
    ]);
    return found !== "";
  }

  private async mergedElsewhere(cwd: string, tip: string) {
    if (!this.forkBranch) return null;
    const ref = `${FORK_REF_PREFIX}${this.forkBranch}`;
    const forkTip = (
      await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
    ).stdout.trim();
    if (!forkTip) return null;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    if (
      !(await isAncestor(cwd, head, forkTip)) ||
      !(await isAncestor(cwd, tip, forkTip)) ||
      (await this.bringsChange(cwd, head, forkTip, tip))
    ) {
      return null;
    }
    return ref;
  }

  private async coveredBy(cwd: string, head: string, published: string, tip: string) {
    const withPublished = await this.mergedTree(cwd, head, published);
    if (withPublished === null) return false;
    const onto = (await isAncestor(cwd, published, head))
      ? head
      : (await isAncestor(cwd, head, published))
        ? published
        : await git(
            cwd,
            [
              "commit-tree",
              withPublished,
              "-p",
              head,
              "-p",
              published,
              "-m",
              UPSTREAM_MERGE_SUBJECT,
            ],
            { env: await this.identityEnv(cwd) },
          );
    return (await this.mergedTree(cwd, onto, tip)) === withPublished;
  }

  /**
   * The newest change the fork brings: the newest commit its computer tagged as a change (with the base it recorded,
   * once git shows that is an ancestor of it), or else the newest commit of its own that isn't a merge.
   */
  private async forkChange(cwd: string, head: string, tip: string) {
    const out = await git(cwd, [
      "log",
      "--topo-order",
      `-n${FORK_CHANGE_SCAN}`,
      "--format=%H%x00%P%x00%s",
      tip,
      `^${head}`,
      ...(this.upstreamTracked ? [`^${UPSTREAM_REF}`] : []),
    ]);
    const tags = await this.forkChangeTags(cwd);
    for (const line of out.split("\n").filter(Boolean)) {
      const [sha = "", parents = "", subject = ""] = line.split("\0");
      const tagged = tags.has(sha);
      if (!tagged && parents.trim().includes(" ")) continue;
      const recorded = tags.get(sha) ?? (await this.baseOf(cwd, sha));
      const base = recorded && (await isAncestorStrict(cwd, recorded, sha).catch(() => false)) ? recorded : undefined;
      return { sha, subject: subject.trim(), ...(base ? { base } : {}) };
    }
    return { sha: tip, subject: "" };
  }

  private async forkDevice(cwd: string) {
    const [all, merged, own] = await Promise.all([
      git(cwd, [
        "for-each-ref",
        "--sort=-*committerdate",
        "--format=%(refname)%00%(contents:subject)",
        FORK_CHANGES_PREFIX,
      ]),
      git(cwd, ["for-each-ref", "--merged=HEAD", "--format=%(refname)", FORK_CHANGES_PREFIX]),
      git(cwd, ["for-each-ref", "--format=%(refname)", CHANGE_TAG_PREFIX]),
    ]);
    const here = new Set(merged.split("\n"));
    const mine = new Set(
      own.split("\n").map((ref) => ref.slice(CHANGE_TAG_PREFIX.length)),
    );
    for (const line of all.split("\n").filter(Boolean)) {
      const [refname = "", device = ""] = line.split("\0");
      const key = refname.slice(FORK_CHANGES_PREFIX.length);
      if (here.has(refname) || mine.has(key)) continue;
      if (device.trim()) return device.trim();
    }
    return "";
  }

  private catchUpLater(ref: string, tip: string, head: string) {
    if (this.catchingUp || this.busy || this.disposed) return;
    if (this.state.merging) return;
    const attempt = `${head}:${tip}`;
    if (this.caughtUp.has(attempt)) return;
    if (this.caughtUp.size > 64) this.caughtUp.clear();
    this.caughtUp.add(attempt);
    this.catchingUp = true;
    void this.exclusive(async (cwd) => {
      if (!(await this.catchUp(cwd, ref, tip))) this.caughtUp.delete(attempt);
    }).finally(() => {
      this.catchingUp = false;
    });
  }

  private async catchUp(cwd: string, ref: string, tip: string) {
    const worktrees = await listWorktrees(cwd);
    if (worktrees.some((tree) => tree.branch?.startsWith(DRAFT_REF_PREFIX))) {
      return false;
    }
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    if (await isAncestor(cwd, tip, head)) return true;
    const tree = await git(cwd, ["rev-parse", `${head}^{tree}`]);
    const ahead = await isAncestor(cwd, head, tip);
    // Catching up only ever adds history: the merge must succeed and give exactly the tree here. Anything else (a
    // clash, or a merge that changes files, such as another computer's resolution of the same clash) is a real change
    // and goes through the account's change and its merge task instead.
    if ((await this.mergedTree(cwd, head, tip)) !== tree) return true;
    const to = ahead
      ? tip
      : await git(
          cwd,
          ["commit-tree", tree, "-p", head, "-p", tip, "-m", CATCH_UP_SUBJECT],
          { env: await this.identityEnv(cwd) },
        );
    await this.moveHead(cwd, head, to);
    // Same tree as before: nothing for the window to accept or refuse, so it is kept as it lands.
    await this.endApply(cwd);
    this.options.log("app-source.caught-up", {
      from: ref === UPSTREAM_REF ? "upstream" : "remote",
    });
    return true;
  }

  private async skippedKeys(cwd: string) {
    if (!this.skipped) {
      const file = path.join(await this.commonDir(cwd), SKIPPED_FILE);
      let saved: unknown = [];
      try {
        saved = JSON.parse(await fs.readFile(file, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.options.log("app-source.skipped-unreadable", {
            message: errorMessage(error),
          });
        }
      }
      // Versions and changes from other computers skipped before one account was one Stella everywhere aren't kept.
      this.skipped = new Set(
        Array.isArray(saved)
          ? saved.filter((key): key is string => typeof key === "string" && SKIP_KEY.test(key))
          : [],
      );
    }
    return this.skipped;
  }

  async skip(key: string): Promise<AppSourceActionResult> {
    if (!SKIP_KEY.test(key)) return { ok: false, error: "Unknown update." };
    const cwd = this.options.stellaAppDir;
    try {
      const skipped = await this.skippedKeys(cwd);
      skipped.add(key);
      const offered = new Set(this.offeredKeys);
      this.skipped = new Set([...skipped].filter((entry) => entry === key || offered.has(entry)));
      const file = path.join(await this.commonDir(cwd), SKIPPED_FILE);
      await fs.writeFile(`${file}.tmp`, JSON.stringify([...this.skipped]));
      await fs.rename(`${file}.tmp`, file);
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
    void this.refresh();
    return { ok: true };
  }

  private async compareRef(cwd: string, head: string, ref: string, knownRefs?: Map<string, KnownRef>) {
    const known = knownRefs?.get(ref);
    const tip = known
      ? known.sha
      : (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).stdout.trim();
    if (!tip || tip === head || (await this.isAncestorCached(cwd, tip, head))) return null;
    const cacheKey = `${head}:${tip}`;
    const cached = this.compareRefCache.get(cacheKey);
    if (cached) return cached;
    const [counts, subject] = await Promise.all([
      git(cwd, ["rev-list", "--left-right", "--count", `${head}...${tip}`]),
      known !== undefined ? Promise.resolve(known.subject) : git(cwd, ["log", "-1", "--format=%s", tip]),
    ]);
    const [ours = 0, count = 0] = counts.split(/\s+/).map(Number);
    const result = {
      status: ours === 0 ? ("ahead" as const) : ("diverged" as const),
      count,
      subject,
    };
    if (this.compareRefCache.size >= 32) this.compareRefCache.clear();
    this.compareRefCache.set(cacheKey, result);
    return result;
  }

  private followBackend() {
    if (this.disposed) return;
    const baseUrl = this.backendUrl();
    this.releases.follow(baseUrl);
    const watchFork = baseUrl && this.options.hasConnectedAccount() ? baseUrl : null;
    this.followUpdates(watchFork);
    if (this.forkWatch?.baseUrl === watchFork) return;
    this.forkWatch?.stop();
    this.forkWatch = null;
    if (!watchFork) return;
    this.forkPushSeen = null;
    const client = this.backendClient(watchFork);
    const stop = client.watch(
      "appSource.fork",
      {},
      (value) => this.onForkPush(value.pushedAt),
      (error) =>
        this.options.log("app-source.fork-watch-failed", {
          message: errorMessage(error),
        }),
    );
    this.forkWatch = { baseUrl: watchFork, stop };
  }

  private followUpdates(baseUrl: string | null) {
    if (this.updateWatch?.baseUrl === baseUrl) return;
    this.updateWatch?.stop();
    this.updateWatch = null;
    this.updates.clear();
    this.requests = [];
    this.accountAutoUpdate = undefined;
    this.autoUpdateSeeded = false;
    if (!baseUrl) return;
    const stop = this.backendClient(baseUrl).watch(
      "appSource.update",
      {},
      (value) => this.onUpdate(value),
      (error) =>
        this.options.log("app-source.update-watch-failed", {
          message: errorMessage(error),
        }),
    );
    this.updateWatch = { baseUrl, stop };
    void this.flushAnnounce();
  }

  private async currentOwner() {
    if (!this.options.hasConnectedAccount()) return null;
    return tokenSubject(await this.options.getAuthToken()) ?? "";
  }

  private async followOwner() {
    if (this.disposed || !this.options.installed || this.linkedCheckout === true) return;
    const prevOwner = this.access ? this.access.owner : this.knownOwner;
    if (!this.options.hasConnectedAccount() && prevOwner === null && !this.access) return;
    const owner = await this.currentOwner().catch(() => (prevOwner === undefined ? null : prevOwner));
    if (this.disposed) return;
    if (prevOwner === undefined) {
      this.knownOwner = owner;
      if (owner !== null && !this.access && this.upstreamTracked && !this.syncWanted) {
        this.wantSync("account");
      }
      return;
    }
    if (owner !== prevOwner) {
      this.knownOwner = owner;
      this.forgetAccount();
      this.wantSync("account");
    }
  }

  private forgetAccount() {
    this.options.log("app-source.account-changed", {});
    this.access = null;
    this.ancestorCache.clear();
    this.forkWaits = 0;
    this.forkBranch = null;
    this.forkUnrelated = false;
    this.shares.clear();
    this.notShared = null;
    this.forkPushSeen = null;
    this.ownForkPushes.clear();
    this.forkPushHeld = null;
    this.forkWatch?.stop();
    this.forkWatch = null;
    this.updateWatch?.stop();
    this.updateWatch = null;
    this.updates.clear();
    this.requests = [];
    this.followBackend();
  }

  private onPublished(version: string | null) {
    this.published = version;
    if (!version || version === this.syncedFor) return;
    void gitRaw(this.options.stellaAppDir, ["rev-parse", "--verify", "--quiet", UPSTREAM_REF])
      .then((result) => {
        if (result.code === 0 && result.stdout.trim() === version) {
          this.syncedFor = version;
          return;
        }
        this.options.log("app-source.published", { version });
        this.wantSync("published");
      })
      .catch(() => this.wantSync("published"));
  }

  private onForkPush(pushedAt: number | null) {
    if (pushedAt === null || pushedAt === this.forkPushSeen) return;
    // Another computer made the account's fork since this one last asked: ask again so the next sync reads it.
    if (this.access && this.access.owner !== null && !this.access.fork) this.access = null;
    const first = this.forkPushSeen === null;
    this.forkPushSeen = pushedAt;
    if (first) {
      if (!this.forkUnrelated) this.wantSync("fork");
      return;
    }
    if (this.forkReports > 0) {
      this.forkPushHeld = pushedAt;
      return;
    }
    this.onOthersForkPush(pushedAt);
  }

  private onOthersForkPush(pushedAt: number) {
    if (this.ownForkPushes.has(pushedAt) || this.forkUnrelated) return;
    this.options.log("app-source.fork-pushed", { pushedAt });
    this.wantSync("fork");
  }

  private wantSync(reason: string) {
    if (!this.syncWanted) this.syncReason = reason;
    if (UPSTREAM_SYNC_REASONS.has(reason)) this.upstreamSyncWanted = true;
    this.syncWanted = true;
    const wait = this.syncNotBefore - steadyNow();
    if (wait <= 0) {
      void this.syncFork();
      return;
    }
    if (this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      if (this.syncWanted) void this.syncFork();
    }, wait);
    this.syncTimer.unref?.();
  }

  /** Verifies that local `UPSTREAM_REF` already holds `expected` and shares history with `HEAD`. */
  private async localUpstreamMatches(cwd: string, expected: string): Promise<boolean> {
    const existing = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`])).stdout.trim();
    if (existing !== expected) return false;
    if (this.upstreamTracked) return true;
    const head = this.knownHead ?? (await git(cwd, ["rev-parse", "HEAD"]));
    if (head === expected) return true;
    return (await gitRaw(cwd, ["merge-base", head, expected])).code === 0;
  }

  async syncFork() {
    if (this.disposed || this.busy || this.syncing || !this.options.installed) return;
    this.syncing = true;
    const cwd = this.options.stellaAppDir;
    const target = this.published;
    const reason = this.syncReason;
    const upstreamOverdue = Date.now() - this.upstreamCheckedAt >= this.upstreamStaleAfterMs;
    const upstreamRequested = this.upstreamSyncWanted || UPSTREAM_SYNC_REASONS.has(reason) || upstreamOverdue;
    let realUpstreamFetched = false;
    let upstreamConfirmedLocal = false;
    let outcome: "done" | "failed" = "failed";
    let forkWait: number | null = null;
    // The existing fork's fetch (or push) failed: what another computer pushed is still owed, so it is tried again
    // with its own backoff even though published Stella was fetched.
    let forkFailed = false;
    try {
      // An unfinished draft holds only what this computer publishes (a new fork, a push); what others published is
      // still fetched, so one draft left open never stops updates or another computer's changes from arriving.
      const drafting = (await this.listWorktreesFast(cwd)).some((tree) => tree.branch?.startsWith(DRAFT_REF_PREFIX));
      this.pushHeldForDraft = drafting;
      this.syncWanted = false;
      this.upstreamSyncWanted = false;
      this.options.log("app-source.sync", { reason });
      this.forkUnrelated = false;
      // Fast no-op path: ReleaseChannel already confirmed the live published tip matches our local UPSTREAM_REF.
      // Never bypasses the real-fetch deadline (`upstreamOverdue`) and never renews `upstreamCheckedAt`.
      const releaseAlreadyCurrent =
        !upstreamOverdue &&
        reason !== "stale" &&
        reason !== "retry" &&
        reason !== "account" &&
        Boolean(target && target === this.syncedFor) &&
        (await this.localUpstreamMatches(cwd, target!));
      if (releaseAlreadyCurrent) {
        this.upstreamTracked = true;
        upstreamConfirmedLocal = true;
        if (!this.options.hasConnectedAccount()) {
          // Record signed-out owner so a later sign-in is detected by `followOwner()` even with `access === null`.
          this.knownOwner = null;
          outcome = "done";
          return;
        }
      }
      const skipUpstreamFetch =
        !upstreamOverdue &&
        (releaseAlreadyCurrent ||
          (!upstreamRequested &&
            this.upstreamTracked &&
            (!target || target === this.syncedFor)));
      const access = await this.sourceAccess();
      if (!access) {
        outcome = "done";
        return;
      }
      // Published Stella first: whether this computer has changes of its own (and so needs a fork) is read against it.
      const upstreamFailure = skipUpstreamFetch
        ? null
        : await this.fetchUpstream(cwd, access.upstream).then(
            () => {
              realUpstreamFetched = true;
              return null;
            },
            (error: unknown) => error ?? new Error("Update check failed."),
          );
      await (async () => {
        let fork = access.fork;
        if (!fork && !drafting && (await this.hasOwnChanges(cwd))) {
          try {
            fork = await this.forkAccess(1);
          } catch (error) {
            // Making a fork takes Artifacts minutes and can fail for a while: look again later, backing off, rather
            // than holding this sync (updates from published Stella carry on meanwhile).
            const hint = isRetryableUnavailable(error) ? (error.retryAfterMs ?? 0) : 0;
            forkWait = Math.min(SYNC_RETRY_MAX_MS, Math.max(hint, SYNC_RETRY_MS) * 2 ** this.forkWaits);
            this.forkWaits += 1;
            throw error;
          }
        }
        if (!fork) return;
        this.forkWaits = 0;
        await this.syncWithFork(cwd, fork, !drafting);
        this.forkFailures = 0;
      })().catch((error) => {
        forkFailed = forkWait === null;
        this.options.log("app-source.fork-sync-failed", {
          message: errorMessage(error),
          ...(forkWait === null ? {} : { retryInMs: forkWait }),
        });
      });
      if (upstreamFailure) throw upstreamFailure;
      outcome = "done";
    } catch (error) {
      this.options.log("app-source.sync-failed", {
        message: errorMessage(error),
      });
    } finally {
      this.syncing = false;
      if (outcome === "done") {
        this.syncFailures = 0;
        if (realUpstreamFetched || upstreamConfirmedLocal) {
          this.syncedFor = target;
        }
        // Only a real remote upstream fetch renews the overdue safety-fetch clock.
        if (realUpstreamFetched) {
          this.upstreamCheckedAt = Date.now();
          this.upstreamStaleAfterMs = staleAfterMs();
        }
        if (forkWait !== null && !this.syncWanted) {
          this.syncWanted = true;
          this.syncReason = "fork-preparing";
          this.syncNotBefore = steadyNow() + forkWait;
        } else if (forkFailed && !this.syncWanted) {
          this.syncWanted = true;
          this.syncReason = "fork-retry";
          this.syncNotBefore = steadyNow() + Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_MS * 2 ** this.forkFailures);
          this.forkFailures += 1;
        }
      } else if (outcome === "failed") {
        this.syncWanted = true;
        this.upstreamSyncWanted = true;
        this.syncReason = "retry";
        this.syncNotBefore =
          steadyNow() + Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_MS * 2 ** this.syncFailures);
        this.syncFailures += 1;
      }
      void this.refresh();
      if (this.syncWanted) this.wantSync(this.syncReason);
    }
  }

  private async syncWithFork(cwd: string, fork: ForkAccess, push: boolean) {
    const ref = `${FORK_REF_PREFIX}${fork.branch}`;
    await git(
      cwd,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        fork.remote,
        `+refs/heads/${fork.branch}:${INCOMING_REF}`,
        `+${CHANGE_TAG_PREFIX}*:${FORK_CHANGES_PREFIX}*`,
      ],
      { env: fetchEnv(fork.token), timeoutMs: 5 * 60_000 },
    );
    await this.recordForkBases(cwd).catch((error: unknown) =>
      this.options.log("app-source.change-bases-failed", { message: errorMessage(error) }),
    );
    if (!(await this.adoptFetched(cwd, ref))) {
      this.forkUnrelated = true;
      this.forkBranch = null;
      this.options.log("app-source.fork-unrelated", {});
      return;
    }
    this.forkBranch = fork.branch;
    if (push) await this.pushIfAhead(cwd, fork);
  }

  private async fetchUpstream(cwd: string, upstream: AppSourceRemote) {
    const fetchBranch = (branch: UpstreamBranch) =>
      git(
        cwd,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          upstream.remote,
          `+refs/heads/${branch}:${INCOMING_REF}`,
        ],
        { env: fetchEnv(upstream.token), timeoutMs: 5 * 60_000 },
      );
    let branch = this.upstreamBranch;
    try {
      await fetchBranch(branch);
    } catch (error) {
      if (branch === LEGACY_UPSTREAM_BRANCH || !isMissingRemoteBranch(error instanceof Error ? error.message : String(error))) {
        throw error;
      }
      branch = LEGACY_UPSTREAM_BRANCH;
      await fetchBranch(branch);
    }
    if (branch !== this.followedBranch) {
      this.options.log("app-source.upstream-branch", { wanted: this.upstreamBranch, following: branch });
      this.followedBranch = branch;
    }
    if (!(await this.adoptFetched(cwd, UPSTREAM_REF))) {
      this.upstreamTracked = false;
      this.options.log("app-source.upstream-unrelated", {});
      return;
    }
    this.upstreamTracked = true;
  }

  private async adoptFetched(cwd: string, ref: string) {
    try {
      const refsOut = await git(cwd, [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)",
        ref,
        INCOMING_REF,
      ]);
      let existing = "";
      let incoming = "";
      for (const line of refsOut.split("\n")) {
        if (!line) continue;
        const [name = "", sha = ""] = line.split("\0");
        if (name === ref) existing = sha;
        else if (name === INCOMING_REF) incoming = sha;
      }
      if (!incoming) return false;
      if (existing && existing === incoming) {
        const alreadyTracked =
          (ref === UPSTREAM_REF && this.upstreamTracked) ||
          (ref !== UPSTREAM_REF && this.forkBranch !== null) ||
          existing === this.knownHead;
        if (alreadyTracked) return true;
        return (await gitRaw(cwd, ["merge-base", "HEAD", INCOMING_REF])).code === 0;
      }
      if ((await gitRaw(cwd, ["merge-base", "HEAD", INCOMING_REF])).code !== 0) return false;
      await git(cwd, ["update-ref", ref, INCOMING_REF]);
      this.ancestorCache.clear();
      return true;
    } finally {
      await gitRaw(cwd, ["update-ref", "-d", INCOMING_REF]).catch(() => undefined);
    }
  }

  private pushToFork() {
    if (!this.forkBranch) {
      // No fork yet (most accounts never change Stella, or anonymous fast launch left `access === null`):
      // resolve access if signed in so an existing fork or the first local change always triggers a sync.
      if (!this.options.hasConnectedAccount() || !this.backendUrl()) return;
      void (async () => {
        let access = this.access;
        if (!access || access.owner === null) {
          access = await this.sourceAccess();
        }
        if (this.disposed || !access || access.owner === null) return;
        if (access.fork) {
          this.wantSync("changes");
          return;
        }
        const own = await this.hasOwnChanges(this.options.stellaAppDir);
        if (own && !this.disposed) this.wantSync("changes");
      })().catch((error) => this.owePush("app-source.fork-push-failed", error));
      return;
    }
    void (async () => {
      const fork = (await this.sourceAccess())?.fork;
      if (fork) await this.pushIfAhead(this.options.stellaAppDir, fork);
    })()
      .catch((error) => this.owePush("app-source.fork-push-failed", error))
      .finally(() => void this.refresh());
  }

  /**
   * A push to the fork failed (directly, or of the merge that shares this computer's changes): what was accepted here
   * is still owed to the other computers, so a sync (fetch, then push) is asked for with its own backoff, and the safety
   * poll asks again while it stays owed.
   */
  private owePush(event: string, error: unknown) {
    this.options.log(event, { message: errorMessage(error) });
    this.pushOwed = true;
    if (this.disposed) return;
    const wait = Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_MS * 2 ** this.pushFailures);
    this.pushFailures += 1;
    this.syncNotBefore = Math.max(this.syncNotBefore, steadyNow() + wait);
    this.wantSync("push-retry");
  }

  /** The fork holds this checkout's accepted commit: nothing is owed any more. */
  private pushLanded() {
    if (this.pushOwed) this.options.log("app-source.fork-push-landed", { tries: this.pushFailures });
    this.pushOwed = false;
    this.pushFailures = 0;
  }

  /** Pushes `commit` (the accepted HEAD, or a merge holding it) as the fork's branch; a failure leaves the push owed. */
  private async pushForkCommit(cwd: string, fork: ForkAccess, commit: string, lease?: string) {
    try {
      await git(
        cwd,
        [
          "push",
          "--quiet",
          ...(lease ? [`--force-with-lease=refs/heads/${fork.branch}:${lease}`] : []),
          fork.remote,
          `${commit}:refs/heads/${fork.branch}`,
        ],
        { env: pushEnv(fork.token), timeoutMs: 5 * 60_000 },
      );
    } catch (error) {
      this.pushOwed = true;
      throw error;
    }
  }

  /**
   * Publishes this checkout to the account's fork. Only an accepted commit goes up, by its SHA: while an apply is in
   * flight (or left unfinished) HEAD may still be refused and taken back, so nothing is pushed until it is kept, and the
   * action that kept it pushes then.
   */
  private async pushIfAhead(cwd: string, fork: ForkAccess) {
    const ref = `${FORK_REF_PREFIX}${fork.branch}`;
    const head = await this.acceptedHead(cwd);
    if (!head) {
      this.options.log("app-source.fork-push-held", { reason: "applying" });
      return;
    }
    const forkTip = await git(cwd, ["rev-parse", "--verify", ref]);
    let pushed = false;
    if (forkTip === head || (await isAncestor(cwd, head, forkTip))) {
      this.notShared = null;
      this.pushLanded();
      if (forkTip === head) this.forkCurrent(cwd);
    } else if (!(await isAncestor(cwd, forkTip, head))) {
      if (await this.onlyPublished(cwd, forkTip)) {
        // The fork holds nothing but published Stella (made just now, from a newer version than this computer's),
        // so this computer's changes replace it instead of being merged with an update first. The lease keeps a
        // push another computer made in between.
        this.notShared = null;
        await this.pushForkCommit(cwd, fork, head, forkTip);
        await git(cwd, ["update-ref", ref, head]);
        this.pushLanded();
        pushed = true;
        this.forkCurrent(cwd);
      } else {
        this.shareLater(cwd, fork);
      }
    } else {
      this.notShared = null;
      await this.pushForkCommit(cwd, fork, head);
      await git(cwd, ["update-ref", ref, head]);
      this.pushLanded();
      pushed = true;
      this.forkCurrent(cwd);
    }
    if ((await this.pushChangeTags(cwd, fork, ref)) || pushed) {
      this.reportForkPush(await git(cwd, ["rev-parse", ref]));
    }
  }

  private forkCurrent(cwd: string) {
    const onForkCurrent = this.options.onForkCurrent;
    if (!onForkCurrent) return;
    void Promise.resolve()
      .then(() => onForkCurrent(cwd))
      .catch((error) => {
        this.options.log("app-source.on-fork-current-failed", {
          message: errorMessage(error),
        });
      });
  }

  private shareLater(cwd: string, fork: ForkAccess) {
    if (this.sharing) {
      this.shareAgain = true;
      return;
    }
    this.sharing = true;
    void this.shareMerge(cwd, fork)
      .catch((error) => this.owePush("app-source.fork-share-failed", error))
      .finally(() => {
        this.sharing = false;
        void this.refresh();
        if (this.shareAgain && !this.disposed) {
          this.shareAgain = false;
          this.pushToFork();
        }
      });
  }

  private async shareMerge(cwd: string, fork: ForkAccess) {
    const ref = `${FORK_REF_PREFIX}${fork.branch}`;
    // Only an accepted HEAD is merged and shared (see pushIfAhead).
    const [head, forkTip] = await Promise.all([
      this.acceptedHead(cwd),
      git(cwd, ["rev-parse", "--verify", ref]),
    ]);
    if (!head) return;
    if (forkTip === head || (await isAncestor(cwd, head, forkTip))) {
      this.pushLanded();
      return;
    }
    // A fast-forward is pushIfAhead's to make.
    if (await isAncestor(cwd, forkTip, head)) return;
    const key = `${forkTip}:${head}`;
    let share = this.shares.get(key);
    if (!share) {
      share = await this.mergeToShare(cwd, forkTip, head);
      if (this.shares.size >= 32) this.shares.clear();
      this.shares.set(key, share);
    }
    if (share.kind !== "merge") {
      this.notShared = share.kind === "nothing" ? null : share.kind;
      return;
    }
    await this.pushForkCommit(cwd, fork, share.merge);
    await git(cwd, ["update-ref", ref, share.merge, forkTip]);
    this.pushLanded();
    this.notShared = null;
    this.options.log("app-source.fork-shared", { merge: share.merge, head });
    await this.pushChangeTags(cwd, fork, ref);
    this.reportForkPush(share.merge);
  }

  private async mergeToShare(cwd: string, forkTip: string, head: string): Promise<Share> {
    const merged = await gitRaw(cwd, [...BUILTIN_MERGE_CONFIG, "merge-tree", "--write-tree", forkTip, head]);
    if (merged.code === 1) {
      this.options.log("app-source.fork-share-held", {
        reason: "conflict",
        files: conflictedPaths(merged.stdout).length,
      });
      return { kind: "conflict" };
    }
    if (merged.code !== 0) {
      throw new Error(merged.stderr.trim() || "Could not work out the merge.");
    }
    const tree = merged.stdout.split("\n")[0]!.trim();
    if (tree === (await git(cwd, ["rev-parse", `${forkTip}^{tree}`]))) {
      return { kind: "nothing" };
    }
    const merge = await git(
      cwd,
      [
        "commit-tree",
        tree,
        "-p",
        forkTip,
        "-p",
        head,
        "-m",
        `${REMOTE_MERGE_SUBJECT} ${head.slice(0, 12)}`,
      ],
      { env: await this.identityEnv(cwd) },
    );
    const gate = await checkMergedUpdate(
      cwd,
      merge,
      `${this.options.updateScratchDir}-share`,
      this.options.log,
      { background: true },
    );
    if (!gate.ok) {
      this.options.log("app-source.fork-share-held", {
        reason: "build",
        output: gate.output.slice(-400),
      });
      return { kind: "build" };
    }
    return { kind: "merge", merge };
  }

  private reportForkPush(tip: string) {
    const baseUrl = this.backendUrl();
    if (!baseUrl || !this.options.hasConnectedAccount()) return;
    this.forkReports += 1;
    void this.backendClient(baseUrl)
      .call("appSource.forkPushed", { tip })
      .then(({ pushedAt }) => {
        this.ownForkPushes.add(pushedAt);
        if (this.ownForkPushes.size > 50) {
          this.ownForkPushes.delete(this.ownForkPushes.values().next().value!);
        }
      })
      .catch((error) => {
        this.options.log("app-source.fork-push-report-failed", {
          message: errorMessage(error),
        });
      })
      .finally(() => {
        this.forkReports -= 1;
        const held = this.forkPushHeld;
        if (this.forkReports > 0 || held === null) return;
        this.forkPushHeld = null;
        this.onOthersForkPush(held);
      });
  }

  private async pushChangeTags(
    cwd: string,
    fork: ForkAccess,
    forkRef: string,
  ): Promise<boolean> {
    const format = "--format=%(refname)%00%(objectname)";
    const own = await git(cwd, ["for-each-ref", `--merged=${forkRef}`, format, CHANGE_TAG_PREFIX]);
    if (!own) return false;
    const pushed = await git(cwd, ["for-each-ref", format, FORK_CHANGES_PREFIX]);
    const onFork = new Set(
      pushed.split("\n").map((line) => line.slice(FORK_CHANGES_PREFIX.length)),
    );
    const tags = own
      .split("\n")
      .filter((line) => line && !onFork.has(line.slice(CHANGE_TAG_PREFIX.length)))
      .map((line) => line.split("\0") as [string, string]);
    if (tags.length === 0) return false;
    await git(
      cwd,
      ["push", "--quiet", fork.remote, ...tags.map(([name]) => `+${name}:${name}`)],
      { env: pushEnv(fork.token), timeoutMs: 5 * 60_000 },
    );
    for (const [name, object] of tags) {
      const key = name.slice(CHANGE_TAG_PREFIX.length);
      await git(cwd, ["update-ref", `${FORK_CHANGES_PREFIX}${key}`, object]);
    }
    return true;
  }

  /** HEAD holds commits published Stella doesn't: the only time a computer needs a fork to push to. */
  private async hasOwnChanges(cwd: string) {
    if (!this.upstreamTracked) return false;
    const ahead = await gitRaw(cwd, ["rev-list", "--count", "--max-count=1", `${UPSTREAM_REF}..HEAD`]);
    return ahead.code === 0 && Number(ahead.stdout.trim()) > 0;
  }

  private async onlyPublished(cwd: string, commit: string) {
    return this.upstreamTracked && (await isAncestor(cwd, commit, UPSTREAM_REF));
  }

  /** The account's fork, made now if there is none. Only a computer with changes of its own to push asks for it. */
  private async forkAccess(attempts = ACCESS_ATTEMPTS): Promise<ForkAccess | null> {
    const access = await this.sourceAccess();
    if (!access || access.owner === null) return null;
    if (access.fork) return access.fork;
    const baseUrl = this.backendUrl();
    if (!baseUrl) return null;
    const made = await this.callAccess(baseUrl, "appSource.access", attempts);
    if (this.access !== access) {
      throw new Error("The account changed while checking for updates.");
    }
    this.access = { owner: access.owner, ...made };
    this.options.log("app-source.fork-made", {});
    return this.access.fork;
  }

  private async sourceAccess(options: { lookForFork?: boolean } = {}): Promise<SourceAccess | null> {
    await this.checkLinkedCheckout();
    const baseUrl = this.backendUrl();
    if (!baseUrl) return null;
    const owner = await this.currentOwner();
    this.knownOwner = owner;
    const cached = this.access;
    if (cached && cached.owner !== owner) this.forgetAccount();
    if (
      cached &&
      cached.owner === owner &&
      !(options.lookForFork && owner !== null && !cached.fork) &&
      Math.min(cached.upstream.expiresAt, cached.fork?.expiresAt ?? Infinity) -
        60_000 >
        serverNow()
    ) {
      return cached;
    }
    const access: SourceAccess =
      owner !== null
        ? { owner, ...(await this.accountAccess(baseUrl)) }
        : { owner, fork: null, upstream: await this.bootstrapAccess(baseUrl) };
    if (owner !== (await this.currentOwner())) {
      throw new Error("The account changed while checking for updates.");
    }
    this.knownOwner = owner;
    this.access = access;
    return access;
  }

  private async bootstrapAccess(baseUrl: string): Promise<AppSourceRemote> {
    const response = await fetch(
      `${baseUrl.replace(/\/+$/, "")}${BOOTSTRAP_PATH}`,
      { method: "POST", signal: AbortSignal.timeout(30_000) },
    );
    if (!response.ok) {
      throw new Error(`Update check failed (${response.status}).`);
    }
    const body = (await response.json()) as { upstream?: AppSourceRemote };
    const upstream = body.upstream;
    if (
      typeof upstream?.remote !== "string" ||
      typeof upstream.token !== "string" ||
      typeof upstream.expiresAt !== "number"
    ) {
      throw new Error("Update check returned an unexpected response.");
    }
    return upstream;
  }

  private backendClient(baseUrl: string): BackendClient {
    if (this.backend?.baseUrl !== baseUrl) {
      this.forkWatch?.stop();
      this.forkWatch = null;
      this.updateWatch?.stop();
      this.updateWatch = null;
      this.backend?.lease.release();
      this.backend = {
        baseUrl,
        lease: leaseBackendClient({
          baseUrl,
          getToken: (request) => this.options.getAuthToken(request),
        }),
      };
    }
    return this.backend.lease.client;
  }

  private async accountAccess(
    baseUrl: string,
  ): Promise<Omit<SourceAccess, "owner">> {
    if (this.remotesUnsupported !== baseUrl) {
      try {
        return await this.callAccess(baseUrl, "appSource.remotes");
      } catch (error) {
        const older =
          error instanceof BackendRequestError &&
          error.code === "NOT_FOUND" &&
          error.message.startsWith("Unknown function");
        if (!older) throw error;
        this.remotesUnsupported = baseUrl;
      }
    }
    return await this.callAccess(baseUrl, "appSource.access");
  }

  private async callAccess(
    baseUrl: string,
    name: "appSource.remotes" | "appSource.access",
    attempts = ACCESS_ATTEMPTS,
  ): Promise<Omit<SourceAccess, "owner">> {
    const client = this.backendClient(baseUrl);
    for (let attempt = 1; ; attempt += 1) {
      try {
        const { fork, upstream } =
          name === "appSource.access"
            ? await client.call("appSource.access", {})
            : await client.call("appSource.remotes", {});
        return {
          fork: fork
            ? {
                remote: fork.remote,
                branch: fork.defaultBranch,
                token: fork.token,
                expiresAt: fork.expiresAt,
              }
            : null,
          upstream,
        };
      } catch (error) {
        if (attempt < attempts && isRetryableUnavailable(error) && !this.disposed) {
          await delay(error.retryAfterMs ?? 2_000);
          continue;
        }
        throw error;
      }
    }
  }
}
