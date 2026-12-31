import {
  CHANGE_PROOFS, PROOF_FETCH, RECEIVED_PROOFS, markAuthored, proofRefspec, verifyChange,
  type ChangeSigner, type ChangeVerifier,
} from "./change-proof.js";
import type { HostHandoff } from "./host-handoff.js";
import { savedAgeMs, serverNow, steadyNow } from "@stella/contracts/server-clock";
import { friendlyDeviceName } from "@stella/contracts/device-files";
import type { AlwaysOnOutcomeNote } from "@stella/contracts/backend/always-on-outcomes";
import { alwaysOnIsActive } from "@stella/contracts/always-on-status";
import type { UpdateFailureCause, UpdatePrepareFailure, UpdateWaitCause } from "@stella/contracts/telemetry/anonymous-counts";
import {
  LEGACY_UPSTREAM_BRANCH,
  RUNE_UPSTREAM_BRANCH,
  isMissingRemoteBranch,
  upstreamBranchFromEnv,
  type UpstreamBranch,
} from "@stella/contracts/app-source-channel";
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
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
  AppSourceReleaseRefusal,
  AppSourceCommit,
  AppSourceConflicts,
  AppSourceDraftOffer,
  AppSourcePreparing,
  AppSourceState,
  AppSourceWaiting,
  AppSourceWaitsFor,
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
import { clearStaleGitLocks } from "@stella/node-shared/app-source/git-locks.js";
import { outsideChildScope } from "@stella/node-shared/app-source/child-scope.js";
import { DRAFT_AGENTS_DIR, installCheckoutGuard } from "./checkout-guard.js";
import { ReleaseChannel } from "./release-channel.js";
import { ShareMirror, ShareUnsupported } from "./share-mirror.js";
import { appSourceNamespaceOf } from "@stella/contracts/app-release";
import { readConfiguredBackendUrl } from "@stella/contracts/stella-api";
import { isInstalledProduct } from "../../app-identity.js";
import { preparePolicy } from "./prepare-ledger.js";
import { DEFAULT_APP_BUNDLES_URL, type VerifiedRelease } from "./prepare-bundle.js";
import {
  pinnedReleaseKeys,
  raiseReleaseFloor,
  readReleaseState,
  releaseEngaged,
  ReleaseFloorError,
  ReleaseJudge,
  releaseStateFile,
  RELEASE_NOTES_FETCH,
  RELEASE_NOTES_REFS,
  type ReleaseRefusal,
  type ReleaseVerdict,
} from "./release-signature.js";
import { AutoTaker, type AutoCandidate } from "./auto-taker.js";
import { watchGitState } from "./git-watch.js";
import { touchesOnlyRuntimeExtensions, touchesRuntimeSource } from "@stella/node-shared/shared/runtime-source-stamp.js";
import { lastWentBack, noteRunningHead, recordStellaUpdate, type StellaUpdateRecord } from "./applied-updates.js";
import type { StellaUpdateTook } from "@stella/contracts/stella-updates";
import {
  MERGE_START_GRACE_MS,
  MERGE_WAIT_MS,
  classifyMerge,
  combinedStatus,
  holdsDraft,
  isMerging,
  mergeMembers,
  readMergeRecord,
  writeMergeRecord,
  type DispatchedAgent,
  type MergeMember,
  type MergeRecord,
  type MergeStatus,
} from "./merge-record.js";
import { tokenSubject } from "../engine-account-access.js";
import type { CoveredWindow, RelaunchHold } from "./update-transition.js";
import type { RendererApplyOutcome } from "../../source/renderer-protocol.js";
import { hostSwapHooks } from "../../../host/kernel/platform-vault.ts";
import * as checkoutMove from "../../../host/kernel/checkout-move.ts";
import type { ApplyJournal as CheckoutJournal, CheckoutGit, DepsRepair } from "../../../host/kernel/checkout-move.ts";
import { launchEnv } from "../../../host/services/ui-env.ts";
import {
  classifyChangeSet,
  classifyUpdate,
  conflictedPaths,
  installs,
  interfaceOnly,
  LOCALE_CATALOG_PREFIX,
  LAUNCHER_MANIFEST,
  sameWorkerLauncher,
  disturbs,
  restartsRuntime,
  waitsForIdle,
  type Disturbs,
  type UpdatePlan,
} from "./update-plan.js";
import {
  buildOnScratch,
  prepareWorkerTree,
  pruneWorkerTrees,
  syncRuntimeExtensions,
  checkMergedUpdate,
  checkRuntimeStarts,
  adoptBootBundles,
  buildRuntimeBytecode,
  prepareInstallAhead,
} from "./update-gate.js";
import {
  nextVersionBun,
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
  unstartedDraftNote,
  remoteMergeBrief,
  remoteMergeDraftName,
  moreStaleDraftsNote,
  staleDraftsBrief,
  undoBrief,
  upstreamMergeBrief,
  type AgentBrief,
  type OwnChange,
  type StaleDraft,
} from "./app-source-briefs.js";
import { alreadyInVersion } from "./draft-contained.js";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";
import { engineNative, hostRunsInEngine } from "@stella/node-shared/shared/engine-native";
import { reloadMainCatalogs, t } from "../i18n-service.js";
import { readerOf } from "@stella/node-shared/storage-formats/probation";
import { applyStepBack, describeStepBack, needsStepBack, prepareStepBack } from "@stella/node-shared/storage-formats/step-back";
import { ActivationFailed, activateLive, requireIdleRuntime, type ExtensionsReload, type LiveActivation } from "./live-activation.js";
import { isLauncherPresent } from "../../launcher-client.js";
import { readReleaseSlots } from "./release-slots.js";
import { PlainUpdateRefused, ReleaseUpdater, type InstallLayout } from "./release-updater.js";

type AppSourceServiceOptions = {
  signAppChange?: ChangeSigner;
  verifyAppChange?: ChangeVerifier;
  /** The editable source checkout (drafts, `modify-stella`): <installRoot>/app when Stella runs from a release slot. */
  stellaAppDir: string;
  /** Where Stella runs from and its install root (#105 release slots); omitted for a developer checkout. */
  installLayout?: InstallLayout;
  /** Swaps the open window to the interface of the finished release unpacked at a slot (renderer-source applyRelease). */
  applyRelease?: (slotDir: string) => Promise<RendererApplyOutcome> | undefined;
  installed: boolean;
  initialState?: unknown;
  broadcast: (state: AppSourceState) => void;
  isAnyWindowVisible: () => boolean;
  live: LiveActivation;
  handoff?: HostHandoff;
  reportLive: (commit: string) => Promise<void>;
  applyRendererChanges: (paths: string[], sourceDir?: string) => Promise<RendererApplyOutcome> | undefined;
  userQuietFor?: () => Promise<number | null>;
  /** How long since a message was last sent or received in Stella's chat (any part of one arriving counts). */
  chatQuietFor?: () => number;
  systemIdle?: { read(): Promise<{ ms: number; source: string } | null>; dispose(): void };
  /** The user is in a full-screen app, game or presentation, or in a call / screen share (the OS's own signals): an automatic restart waits it out. */
  userOccupied?: {
    read(): Promise<{ occupied: false } | { occupied: true; why: "fullscreen" | "presentation" | "game" | "call" | "screen-share"; detail: string }>;
    dispose(): void;
  };
  stellaFocused?: () => boolean;
  recordingOpen?: () => boolean;
  voiceActive?: () => boolean;
  dictationActive?: () => boolean;
  meetingCaptureActive?: () => Promise<boolean>;
  pendingDialogs?: () => boolean;
  replying?: () => Promise<boolean>;
  /** A model answer is being generated now; an in-place interface swap waits only for this, not for a whole turn. */
  answering?: () => Promise<boolean>;
  /** Anything running in the runtime: Stella's turn or a task. */
  relaunch: (options?: { keepRuntime?: boolean; retained?: boolean }) => void;
  hasConnectedAccount: () => boolean;
  getBackendUrl: () => string | null;
  getAuthToken: TokenProvider;
  onAccountChange?: (listener: () => void) => () => void;
  log: (event: string, data: Record<string, unknown>) => void;
  onForkCurrent?: (cwd: string) => void | Promise<void>;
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
  agentRunning?: (agent: DispatchedAgent, purpose?: "finished-draft") => Promise<boolean | null>;
  getDeviceId?: () => string | null;
  modelResolve?: ModelResolve;
  onUpdateFailed?: (version: string, cause: UpdateFailureCause) => void;
  stellaDataDir?: string;
};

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
  ref: string;
  tip: string;
  approved?: string | null | false;
  /** Only a fresh click on this exact account target, never a saved intent for its release. */
  localApproval?: string | null;
  version?: string;
  emptyMessage: string;
  subject: string;
  trustIdenticalTree: boolean;
  /** None for a draft made on an older version: every one waiting goes to one task (dispatchStale). */
  brief?: (
    plan: Extract<UpdatePlan, { kind: "clean" | "conflict" }>,
    head: string,
    gateOutput?: string,
    changes?: OwnChange[],
  ) => AgentBrief;
  /** Where a draft that needs a task is left, for whoever puts in several to hand over together. */
  collect?: StaleDraft[];
  pendingDraft: string;
  pendingDraftExists: boolean;
  settle?: (to: string) => Promise<void>;
  wanted?: Wanted;
  wantedFrom?: Wanted;
  recheck?: Recheck;
  withoutTask?: boolean;
  change?: MergedChange;
  receipt?: Receipt;
  automatic?: Wanted;
};

type DraftState = { state: "worktree"; path: string } | { state: "ready" | "stale"; tip: string } | { state: "none" };

type MergedChange = { named: string; summary: string; device: string; tip: string; base?: string };

type Recheck = "moment";
type Moment = "unfocused" | "idle" | "quiet";
type MomentJudgement = { moment: Moment; detail?: string } | { moment: null; waitingOn: string; detail: string };

const spokenMs = (ms: number) => (ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

type ApplyJournal = CheckoutJournal<Receipt>;

type Receipt = { draft?: string; draftTip?: string; change?: MergedChange };

type UndoSettle = { sha: string; revert: string; seenArrived?: { at: number; sha: string; revert?: string } | null };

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
  /** Set when the account shares through R2 (share-mirror.ts) instead of an Artifacts fork; remote is its mirror. */
  share?: ShareMirror;
};

const SHARE_BRANCH = "main";
const SHARE_RECHECK_MS = 60 * 60_000;

type SourceAccess = {
  owner: string | null;
  fork: ForkAccess | null;
  upstream: AppSourceRemote;
};

const STATE_SAFETY_POLL_MS = 5 * 60_000;
/** How often an install on the plain path asks its channel for a newer finished release (also at start and on a notice). */
const PLAIN_CHECK_MS = 15 * 60_000;
const PLAIN_VERDICT_MS = 30_000;
const staleAfterMs = () => UPSTREAM_STALE_MS + Math.floor(Math.random() * UPSTREAM_STALE_JITTER_MS);
/** Everything short of a relaunch goes in once the chat has been this quiet (Rahul, #156262). */
const CHAT_QUIET_MS = 5_000;
const AUTO_APPLY_RETRY_MS = 500;
const PLAIN_WAIT = "plain update";
/** From `git push --porcelain`: a line per ref, marked "=" when the remote already had it. */
const changedByPush = (said: string) => said.split("\n").some((line) => /^[ +*-]\t/.test(line));
const AUTO_UPDATE_POLL_MS = 5_000;
/** An update that relaunches Stella goes in by itself once nobody has touched the computer for this long. */
const IDLE_MS = 5 * 60_000;
const WAIT_LOG_REPEAT_MS = 15 * 60_000;
const AUTO_SHOWN_AFTER_FAILURES = 3;
const RELAUNCH_STATE_HOLD_MS = 60_000;
const LAUNCH_SYNC_DELAY_MS = 5_000;
const TIDY_PACKAGES_DELAY_MS = 90_000;
const SYNC_RETRY_MS = 30_000;
const SYNC_RETRY_MAX_MS = 10 * 60_000;
/** A retry wait spread over ±50%: desktops that failed together (a release every desktop fetched at once) don't all come back at once. */
const spreadRetry = (ms: number) => Math.round(ms * (0.5 + Math.random()));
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
const APPLY_CHECKS_FILE = "stella-apply-checks.json";

type PendingChecks = { from: string; to: string; dirty: string[]; at: number };
const MERGE_CHANGES_DIR = "stella-merge-changes";
const MERGE_CHANGE_KEEP_MS = 7 * 24 * 60 * 60_000;
const KEPT_DRAFTS_PREFIX = "refs/stella/kept-drafts/";
const KEPT_DRAFT_FOLDERS = ".kept";
const KEPT_DRAFT_KEEP_MS = 30 * 24 * 60 * 60_000;
const SET_ASIDE_DIR = "stella-set-aside";

/**
 * Whether a set-aside folder holds a git repository anywhere in it (a .git, or a whole broken .git kept as broken-git):
 * someone's work with history of its own, or the only copy of their commits.
 */
const holdsRepository = async (dir: string): Promise<boolean> => {
  let budget = 20_000;
  const walk = async (current: string, depth: number): Promise<boolean> => {
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (--budget < 0) return true;
      if (entry.name === ".git" || (entry.name === "broken-git" && entry.isDirectory())) return true;
      if (entry.isDirectory() && !entry.isSymbolicLink() && depth < 8 && (await walk(path.join(current, entry.name), depth + 1))) return true;
    }
    return false;
  };
  return walk(dir, 0);
};
/** How much set-aside files may take before the oldest go: below it, nothing set aside is ever deleted. */
const SET_ASIDE_ROOM = 1024 ** 3;
const sizeOf = async (target: string): Promise<number> => {
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of await fs.readdir(target).catch(() => [] as string[])) total += await sizeOf(path.join(target, entry));
  return total;
};
/**
 * What an update set aside (files nobody committed in the checkout, edits the source syncer found) may be the only copy
 * of someone's work, and nobody is told it moved. So it stays while it takes little room; only past SET_ASIDE_ROOM do
 * the oldest folders over 30 days go, and never one that holds a repository (someone's own, or a whole .git set aside).
 */
const sweepSetAside = async (root: string, now: number) => {
  const entries = await fs.readdir(root).catch(() => [] as string[]);
  const sized = await Promise.all(entries.map(async (entry) => ({ entry, at: Number(entry), size: await sizeOf(path.join(root, entry)) })));
  let total = sized.reduce((sum, { size }) => sum + size, 0);
  for (const { entry, at, size } of sized.filter(({ at }) => Number.isFinite(at)).sort((a, b) => a.at - b.at)) {
    if (total <= SET_ASIDE_ROOM || now - at <= KEPT_DRAFT_KEEP_MS) break;
    if (await holdsRepository(path.join(root, entry))) continue;
    await fs.rm(path.join(root, entry), { recursive: true, force: true }).catch(() => undefined);
    total -= size;
  }
};
const UPSTREAM_MERGE_SUBJECT = "Merge the published Stella update";
const REMOTE_MERGE_SUBJECT = "Merge the changes from another computer";
const CATCH_UP_SUBJECT = "Catch up with Stella on your other computers";
const SKIP_KEY = /^draft:[0-9a-f]{40}([0-9a-f]{24})?$/;
const FORK_REF_PREFIX = "refs/remotes/stella-fork/";
const UPSTREAM_REF = "refs/remotes/stella-upstream/main";
const COMMIT_AGENTS_DIR = "stella-commits";
const CHANGE_TAG = "stella-change/";
const CHANGE_TAG_PREFIX = `refs/tags/${CHANGE_TAG}`;
const FORK_CHANGES_PREFIX = "refs/stella/fork-changes/";
/** The revision of each change tag this computer last pushed: pushed once, not again after an older app puts back its own. */
const CHANGE_PUSHED_PREFIX = "refs/stella/change-pushed/";
/** Where the other side's change tags are fetched when the record of them is taken afresh, before it replaces it. */
const FORK_CHANGES_FRESH_PREFIX = "refs/stella/fork-changes-fresh/";
/** Which copy the record under FORK_CHANGES_PREFIX came from: "share" or "fork". */
const FORK_CHANGES_FROM_KEY = "stella.forkChangesFrom";
const CHANGE_BASE_TRAILER = "Stella-Base:";
const CHANGE_BASES_DIR = "stella-change-bases";
const FORK_CHANGE_SCAN = 500;
const BOOTSTRAP_PATH = "/api/app-source/bootstrap";
const RESULT_REF = "refs/stella/update-result";
const UPSTREAM_REF_PREFIX = "refs/remotes/stella-upstream/";
const INCOMING_REF = "refs/stella/incoming";
const REFUSED_RELEASE_PREFIX = "refs/stella/release-refused/";
/** What a fork can have: its branch, the change tags taken from it, and the upstream history it was made on. */
const FORK_NEGOTIATION_TIPS = [FORK_REF_PREFIX, FORK_CHANGES_PREFIX, UPSTREAM_REF_PREFIX] as const;

type ReleaseGate =
  | { ok: true; raise: { keyId: string; issuedAt: number; version: string; namespace: string; branch: string } | null }
  | { ok: false; why: ReleaseRefusal; detail: string; version: string };
const RETURNED_FROM_REF = "refs/stella/returned-from";
/** The last version whose runtime was seen to start (proveRunningVersion). */
const RUNTIME_STARTED_REF = "refs/stella/runtime-started";
/** The launcher's: the version it goes back to when one doesn't start. */
const KNOWN_GOOD_REF = "refs/stella/known-good";
const CLAIM_RETRY_MS = 5 * 60_000;
const PLAN_TTL_MS = 10 * 60_000;
const APPLY_ANNOUNCE_TIMEOUT_MS = 8_000;
const MERGE_CLAIM_RENEW_MS = 20 * 60_000;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
const RETRYABLE = new Set<AppSourceFailure>(["not-ready", "in-progress", "unexpected"]);
const REJECTED_DIR = "stella-rejected";
const UNDO_AGENTS_DIR = "stella-undo-agents";
const retryInMs = (failures: number) => Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS);
const ACCESS_ATTEMPTS = 5;

const requestKey = (request: AppSourceUpdateRequest) => `${request.version}:${request.at}`;

type VersionWanted = Extract<Wanted, { kind: "version" }>;

const pendingVersion = (intent: UpdateIntent): VersionWanted | null =>
  intent.wanted.find((entry): entry is VersionWanted => entry.kind === "version") ?? null;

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
type SlotsMove = "draft" | "fork" | "undo" | "update";

class PlainFailure extends Error {
  constructor(
    readonly reason: AppSourceFailure,
    message: string,
  ) {
    super(message);
  }
}

/** A version whose runtime doesn't start (checkRuntimeStarts), with what the check said. */
class RuntimeWouldNotStart extends PlainFailure {
  constructor(readonly output: string) {
    super("would-not-start", "This version of Stella would not start, so it wasn't applied.");
  }
}

class AutomaticOff extends PlainFailure {
  constructor() {
    super("in-progress", "Automatic updates were turned off, so this update waits for Update.");
  }
}

const installsItself = (record: PreparedUpdate | null): record is PreparedUpdate & { to: string } =>
  Boolean(record?.to && (record.gate === null || record.gate.ok));

const AUTO_CUT_SHORT_TRIES = 2;

const checkoutRefusal = () =>
  new PlainFailure(
    "unavailable",
    "Stella runs from a developer checkout here; updates don't change its working tree.",
  );

type RejectionProblem =
  | "stoppedRunning"
  | "stoppedShowing"
  | "runtimeStopped"
  | "runtimeWouldNotStart"
  | "windowCouldNotShow";

const REJECTION_KEY_PREFIX = "desktop.appSource.problem.";

const rejectionKey = (problem: RejectionProblem) => `${REJECTION_KEY_PREFIX}${problem}`;

const rejectionText = (stored: string) =>
  stored.startsWith(REJECTION_KEY_PREFIX) ? t(stored) : stored;

class RendererRejected extends Error {
  constructor(
    readonly problem: RejectionProblem,
    readonly detail: string,
  ) {
    super(rejectionKey(problem));
  }
}

class TakeBackIncomplete extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
    readonly left: string,
  ) {
    super("This change stopped Stella from showing, and taking it back didn't finish.");
  }
}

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

const updateFailureCause = (reason: AppSourceFailure | undefined): UpdateFailureCause => {
  switch (reason) {
    case "nothing":
    case "unavailable":
    case "gone":
    case "unsigned":
    case "older":
    case "unchecked":
    case "data-newer":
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

/** What the window says about a refused release; the reasons the signature check has are finer than a person needs. */
const releaseRefusalKind = (why: ReleaseRefusal): AppSourceReleaseRefusal =>
  why === "rollback" ? "older" : why === "unreadable" || why === "unwritable" || why === "no-key" ? "unchecked" : "unsigned";

const RELEASE_REFUSED_SENTENCE: Record<AppSourceReleaseRefusal, string> = {
  unsigned: "This version of Stella doesn't carry a valid signature from Stella, so it wasn't installed.",
  older: "This version of Stella is older than one already installed here, so it wasn't installed.",
  unchecked: "Stella couldn't check this version's signature, so it wasn't installed.",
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
 * v1. A v2 fetch the server fails is tried once more on v1 (fetchArtifacts):
 * since #103 v1 fetches with long histories got through where v2 didn't.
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

/**
 * A fetch that failed on Artifacts' side rather than on ours or on the request: a 5xx, or a negotiation answer that
 * never came ("expected 'acknowledgments'", a hang-up mid-pack). 4xx (an expired token, no access) and git's own
 * refusals (a missing branch) are not: protocol v1 would fail them the same way.
 */
const serverSideFetchFailure = (message: string) =>
  !/\bHTTP 4\d\d\b|returned error: 4\d\d\b/.test(message) &&
  /\bHTTP 5\d\d\b|returned error: 5\d\d\b|\bRPC failed\b|expected '(?:acknowledgments|packfile|shallow-info|wanted-refs|ready)'|remote end hung up|early EOF|unexpected disconnect|bad band|protocol error/i.test(
    message,
  );

const gitFailureText = (result: { stdout: string; stderr: string }, what: string) =>
  result.stderr.trim() || result.stdout.trim() || `git ${what} failed`;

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

/** The launcher's backend (VITE_STELLA_BACKEND_URL), an http(s) address normalized as the account service stores it. */
function launcherBackendUrl(): string | null {
  const raw = process.env.VITE_STELLA_BACKEND_URL?.trim();
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  return readConfiguredBackendUrl(raw)?.replace(/\/+$/, "") || null;
}

export class AppSourceService {
  private readonly options: AppSourceServiceOptions;
  private state: AppSourceState = EMPTY_STATE;
  private publishedState = JSON.stringify(EMPTY_STATE);
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;
  private relaunching = false;
  private heldFor: AppSourceState["heldFor"];
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  private syncing = false;
  private syncWanted = false;
  private upstreamSyncWanted = true;
  private pushHeldForDraft = false;
  private renewingClaim = false;
  private syncNotBefore = 0;
  private upstreamCheckedAt = Date.now();
  private upstreamStaleAfterMs = staleAfterMs();
  private syncFailures = 0;
  private forkFailures = 0;
  private pushOwed = false;
  private pushFailures = 0;
  private forkWaits = 0;
  private syncTimer: NodeJS.Timeout | null = null;
  private published: string | null = null;
  private syncedFor: string | null = null;
  /** A signed slot owns this notice; not syncedFor until its source is actually here. */
  private deferredUpstream: string | null = null;
  private readonly upstreamBranch: UpstreamBranch = upstreamBranchFromEnv(process.env, RUNE_UPSTREAM_BRANCH);
  private followedBranch: UpstreamBranch = this.upstreamBranch;
  /** A checkout, a test copy or an unpublished launcher: test-only overrides (keys, budgets, bundle host) apply. */
  private readonly testOverrides = !isInstalledProduct() || process.env.STELLA_LAUNCHER_PUBLISHED?.trim() === "0";
  private readonly releaseKeys = pinnedReleaseKeys(this.testOverrides);
  private readonly releaseJudge = new ReleaseJudge(this.releaseKeys.keys);
  private upstreamRemoteUrl: string | null = null;
  private readonly releaseLogged = new Set<string>();
  private releaseRefused: { version: string; why: ReleaseRefusal } | null = null;
  private wentBack: AppSourceState["wentBack"] | null = null;
  /** Not known yet whether the last update is what runs: it isn't announced until it is. */
  private wentBackUnknown = false;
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
  private knownOwner: string | null | undefined = undefined;
  private remotesUnsupported: string | null = null;
  /** A server found without shares, and when: asked again after SHARE_RECHECK_MS, as servers gain them by a deploy. */
  private shareUnsupported: { baseUrl: string; at: number } | null = null;
  private shareSupported: string | null = null;
  private shareMirror: { baseUrl: string; owner: string; mirror: ShareMirror } | null = null;
  private forkBranch: string | null = null;
  private forkUnrelated = false;
  private shares = new Map<string, Share>();
  private notShared: "conflict" | "build" | null = null;
  private sharing = false;
  private shareAgain = false;
  private upstreamTracked = false;
  private linkedCheckout: boolean | null = null;
  private launchedHead: string | null = null;
  private linkedCheck: Promise<void> | null = null;
  private checkoutWired = false;
  private checkoutReadying: Promise<boolean> | null = null;
  /** Bumped when the checkout is unwired (its .git about to be rebuilt): wiring begun before that doesn't land. */
  private checkoutEpoch = 0;
  private gitDirs: { gitDir: string; commonDir: string } | null = null;
  private stopGitWatch: (() => void) | null = null;
  private stopAccountWatch: (() => void) | null = null;
  private merge: MergeRecord | null | undefined;
  private mergeSettledNoted: MergeRecord | null = null;
  private mergeWrites: Promise<unknown> = Promise.resolve();
  private mergeDoneSeen: { record: MergeRecord; at: Map<string, number> } | null = null;
  private offers = new Map<string, Offer>();
  private accountChange: {
    head: string;
    tip: string;
    named: string;
    base?: string;
    summary: string;
    device: string;
  } | null = null;
  private readyMergeDrafts = new Set<string>();
  private accountAutoUpdate: boolean | null | undefined = undefined;
  private autoUpdateSeeded = false;
  private catchingUp = false;
  private caughtUp = new Set<string>();
  private skipped: Set<string> | null = null;
  private offeredKeys: string[] = [];
  private readonly life = new AbortController();
  private get disposed() {
    return this.life.signal.aborted;
  }
  private readonly auto = new AutoTaker(this.life.signal, () => this.autoCandidates(), retryInMs);
  private timeline: { last: number; startedAt: number; steps: string[] } | null =
    null;
  private readonly onFocus = () => void this.refresh();

  private readonly rejected = new Map<string, string>();
  private readonly refusedBases = new Set<string>();
  private autoUpdateTurningOff = 0;
  private readonly toldTasks = new Set<string>();
  private autoVersion: string | null = null;
  private readonly disruptions = new Map<string, Disturbs>();
  private announceTimer: NodeJS.Timeout | null = null;
  private announcing = false;
  private announceFailures = 0;
  private readonly preparer: UpdatePreparer;
  private readonly updates = new Map<string, AppSourceUpdate>();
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
  private readonly reported = new Map<string, Promise<void>>();
  private fetchingResult: string | null = null;
  private readonly resultWait = new Map<string, { failures: number; at: number }>();
  private applyJournal: ApplyJournal | null | undefined = undefined;
  private applyGen = 0;
  private depsOwed: boolean | undefined = undefined;
  private pollSettling = false;
  private resultUnusable: string | null = null;
  private readonly waits = new Map<string, { key: string; idle: boolean; on: string; since: number; loggedAt: number }>();
  /** What turned down the last try of an update being put in, by its auto-taker key. */
  private readonly refused = new Map<string, AppSourceWaitsFor>();
  /** When somebody last used Stella, where the system can't say when the computer was last touched. */
  private stellaUsedAt: number | null = null;
  private versionReady: string | null = null;
  private versionConflicts: AppSourceConflicts | null = null;
  private offeredVersion: string | null = null;
  private offeredAccountTarget: string | null = null;
  private offeredPhase: "preparing" | "merge" | "ready" | "other" = "other";
  private readonly ancestorCache = new Map<string, boolean>();
  private readonly inVersionCache = new Map<string, { version: string | null } | "looking">();
  private readonly draftShapeCache = new Map<string, { files: number; restart: boolean; interfaceOnly: boolean }>();
  private readonly compareRefCache = new Map<string, { status: "ahead" | "diverged"; count: number; subject: string }>();
  private publishedSetCache: { tip: string; set: Set<string> } | null = null;
  private headLogPath: string | null = null;
  private headMovesCache: { key: string; moves: Map<string, HeadMove> } | null = null;
  private recentCache: { key: string; rows: RecentRow[] } | null = null;
  private changeMetaVersion = 0;
  private cachedIdentityEnv: Promise<NodeJS.ProcessEnv | undefined> | null = null;
  /** The plain update path (#105): finished signed releases into slots, for an install with no changes of its own. */
  private readonly plainUpdater: ReleaseUpdater | null;
  private plainVerdict: { plain: boolean; at: number } | null = null;

  constructor(options: AppSourceServiceOptions) {
    this.options = options;
    if (options.initialState && typeof options.initialState === "object") {
      this.state = options.initialState as AppSourceState;
      this.publishedState = JSON.stringify(this.state);
    }
    this.preparer = new UpdatePreparer({
      cwd: options.stellaAppDir,
      root: `${options.updateScratchDir}-prepared`,
      work: `${options.updateScratchDir}-prepare-jobs`,
      legacyScratch: `${options.updateScratchDir}-prepare`,
      log: options.log,
      onPrepared: () => void this.refresh(),
      onProgress: () => void this.refresh(),
      model: () => options.modelResolve ?? null,
      policy: preparePolicy(this.testOverrides),
      releaseKeys: () => this.releaseKeys.keys,
      bundleBase: (this.testOverrides && process.env.STELLA_APP_BUNDLES_URL?.trim()) || DEFAULT_APP_BUNDLES_URL,
    });
    const layout = options.installLayout;
    this.plainUpdater =
      layout?.installRoot && options.installed
        ? new ReleaseUpdater({
            layout,
            live: options.live,
            checkRuntimeQuiet: () => this.checkRuntimeQuiet(),
            ...(options.handoff ? { handoff: options.handoff, checkHandoff: (automatic: Disturbs | null) => this.checkHandoff(automatic) } : {}),
            reportLive: options.reportLive,
            branch: () => this.followedBranch,
            keys: () => this.releaseKeys.keys,
            baseUrl: (this.testOverrides && process.env.STELLA_APP_BUNDLES_URL?.trim()) || DEFAULT_APP_BUNDLES_URL,
            allowLocal: this.testOverrides && Boolean(process.env.STELLA_APP_BUNDLES_URL?.trim()),
            log: options.log,
            ...(options.stellaDataDir ? { stellaDataDir: options.stellaDataDir } : {}),
            webviewDataDir: path.join(app.getPath("userData"), "WebView2"),
            applyRelease: (slotDir) => options.applyRelease?.(slotDir),
            applyRendererChanges: (paths, sourceDir) => options.applyRendererChanges(paths, sourceDir),
            reloadCatalogs: (fromAppDir) => reloadMainCatalogs(fromAppDir),
            ...(options.beforeRelaunch ? { beforeRelaunch: options.beforeRelaunch } : {}),
            relaunch: options.relaunch,
            holdStateForRelaunch: () => this.holdStateForRelaunch(),
            onChange: () => void this.refresh(),
            // The syncer is about to set the checkout's .git aside and build a new one: the watch on it lets go first.
            beforeRebuildGit: () => this.unwireCheckout(),
            // Right after the syncer made or moved the checkout: the launcher signs its HEAD, and a checkout that
            // didn't exist at start (a fresh install's) gets the git watch, the checkout guard and the merge settings.
            afterSourceSync: async (dir) => {
              await options.afterApply?.(dir);
              await this.ensureCheckoutReady();
            },
            ...(options.afterApply ? { signHead: options.afterApply } : {}),
            resolveUpstream: async () => {
              const access = await this.sourceAccess().catch(() => null);
              if (access) return { remote: access.upstream.remote, gitEnv: fetchEnv(access.upstream.token) };
              return this.upstreamRemoteUrl ? { remote: this.upstreamRemoteUrl } : null;
            },
            ...(options.beforeMove ? { signCommit: options.beforeMove } : {}),
            ledgerFile: `${options.updateScratchDir}-plain-ledger.json`,
            policy: preparePolicy(this.testOverrides),
          })
        : null;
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

  get runningAppDir() {
    return this.plainUpdater?.runningAppDir ?? this.options.installLayout?.runningAppDir ?? this.options.stellaAppDir;
  }

  start(options: { skipLaunchSettle?: boolean } = {}) {
    if (this.disposed || this.timers.length > 0) return;
    if (this.releaseKeys.problem) {
      this.options.log("app-source.release-signature-key-ignored", { message: this.releaseKeys.problem });
    }
    app.on("browser-window-focus", this.onFocus);
    const poll = setInterval(() => {
      if (this.options.isAnyWindowVisible()) void this.refresh();
      this.followAccount();
      void this.renewMergeClaim().catch((error: unknown) =>
        this.options.log("app-source.merge-claim-renew-failed", { message: errorMessage(error) }),
      );
      if (this.pushOwed && !this.syncWanted && !this.disposed) this.wantSync("push-retry");
      if (
        this.options.installed &&
        !this.disposed &&
        Date.now() - this.upstreamCheckedAt >= this.upstreamStaleAfterMs
      ) {
        this.upstreamSyncWanted = true;
        if (!this.syncWanted) this.wantSync("stale");
      }
      if (
        this.options.installed &&
        !this.pollSettling &&
        (this.applyJournal?.phase === "kept" ||
          this.depsOwed === true)
      ) {
        this.pollSettling = true;
        this.queue = this.queue.then(() =>
          this.settleApply(this.options.stellaAppDir, false)
            .then(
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
    // Before the launch settle reads the checkout (a fresh install's checkout, made later, gets it in ensureCheckoutReady).
    if (this.options.installed && existsSync(path.join(this.options.stellaAppDir, ".git"))) {
      const dir = this.options.stellaAppDir;
      this.queue = this.queue.then(() =>
        excludeMergeTemps(dir).catch((error: unknown) =>
          this.options.log("app-source.merge-temps-exclude-failed", { message: errorMessage(error) }),
        ),
      );
    }
    this.wentBackUnknown = this.options.installed === true;
    if (this.options.installed && !options.skipLaunchSettle) {
      this.queue = this.queue.then(() =>
        this.settleApply(this.options.stellaAppDir, true).catch((error: unknown) =>
          this.options.log("app-source.apply-settle-failed", { message: errorMessage(error) }),
        ),
      );
      this.queue = this.queue.then(() =>
        this.settleRefusal(this.options.stellaAppDir).catch((error: unknown) =>
          this.options.log("app-source.refusal-settle-failed", { message: errorMessage(error) }),
        ),
      );
      if (!this.plainUpdater?.runsFromSlot) this.queue = this.queue.then(() => this.noteRunning(this.options.stellaAppDir));
      else this.queue = this.queue.then(() => this.noteLeftOwnVersion());
    }
    if (this.wentBackUnknown) this.queue = this.queue.then(() => this.showWentBack());
    // From a release slot the checkout isn't what runs: the supervisor proves the slot (slots.json knownGood), and
    // the checkout's HEAD may lag behind until the source syncer brings it along.
    if (this.options.installed && !this.plainUpdater?.runsFromSlot) {
      this.queue = this.queue.then(() => this.proveRunningVersion(this.options.stellaAppDir, options.skipLaunchSettle ? "host swap" : "launch"));
    }
    const plain = this.plainUpdater;
    if (plain) {
      void plain.start().then(() => plain.check());
      const checks = setInterval(() => void plain.check(), PLAIN_CHECK_MS);
      checks.unref?.();
      this.timers.push(checks);
    }
    this.syncNotBefore = steadyNow() + LAUNCH_SYNC_DELAY_MS;
    this.wantSync("launch");
    // The backend is followed whether or not the checkout exists yet (a fresh install starting from a release slot
    // has none until the source syncer makes it; afterSourceSync finishes this then).
    void this.ensureCheckoutReady().then(() => {
      this.followBackend();
    });
    void this.refresh();
  }

  private checkLinkedCheckout(): Promise<void> {
    this.linkedCheck ??= this.readLinkedCheckout().then(() => {
      // No repository yet: looked at again next time (the source syncer may have made it by then).
      if (!this.gitDirs) this.linkedCheck = null;
    });
    return this.linkedCheck;
  }

  /**
   * Sets the checkout up once it is there: the git watch (drafts finishing, HEAD moving), the merge temp excludes,
   * rerere and the checkout guard. Idempotent; a checkout that doesn't exist yet is set up when it is called again
   * (at start, and after the source syncer made it).
   */
  private ensureCheckoutReady(): Promise<boolean> {
    if (this.checkoutWired) return Promise.resolve(true);
    if (this.checkoutReadying) return this.checkoutReadying;
    const epoch = this.checkoutEpoch;
    this.checkoutReadying = (async () => {
      try {
        await this.checkLinkedCheckout();
        if (!this.gitDirs || this.disposed || epoch !== this.checkoutEpoch) return false;
        this.watchGit();
        if (this.checkoutWired) return true;
        this.checkoutWired = true;
        if (this.options.installed) {
          const dir = this.options.stellaAppDir;
          this.queue = this.queue.then(() =>
            excludeMergeTemps(dir).catch((error: unknown) =>
              this.options.log("app-source.merge-temps-exclude-failed", { message: errorMessage(error) }),
            ),
          );
          void this.rememberResolutions();
        }
        if (this.linkedCheckout === false && process.env.STELLA_DRAFT_COPY !== "1") {
          void installCheckoutGuard(this.options.stellaAppDir, this.options.log).catch((error: unknown) =>
            this.options.log("app-source.checkout-guard-failed", {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
        return true;
      } finally {
        // Unwired meanwhile: checkoutReadying is already the next wiring's (or none).
        if (epoch === this.checkoutEpoch) this.checkoutReadying = null;
      }
    })();
    return this.checkoutReadying;
  }

  /**
   * Lets go of the checkout before the source syncer rebuilds its .git: the git watch's directory handles closed (on
   * Windows a folder with one open inside can't be renamed, and elsewhere the watch would stay on the old folder), and
   * the checkout set up again from scratch by ensureCheckoutReady once the new .git is there (afterSourceSync).
   */
  private unwireCheckout() {
    this.checkoutEpoch += 1;
    this.stopGitWatch?.();
    this.stopGitWatch = null;
    this.gitDirs = null;
    this.linkedCheck = null;
    this.checkoutReadying = null;
    this.checkoutWired = false;
  }

  private async readLinkedCheckout() {
    const epoch = this.checkoutEpoch;
    const dirs = await gitRaw(this.options.stellaAppDir, [
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
    ]).catch(() => null);
    const [gitDir = "", commonDir = ""] = dirs?.code === 0 ? dirs.stdout.trim().split("\n") : [];
    // From a release slot, a .git with no commit on HEAD (an empty one a failed first sync left, or one git can't read)
    // is the source syncer's to rebuild: it isn't watched until then (a watch's open folders would keep it in place).
    const usable =
      Boolean(gitDir && commonDir) &&
      (!this.plainUpdater?.runsFromSlot ||
        (await gitRaw(this.options.stellaAppDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => null))?.code === 0);
    if (epoch !== this.checkoutEpoch) return;
    this.linkedCheckout = Boolean(gitDir && commonDir && path.resolve(gitDir) !== path.resolve(commonDir));
    if (usable) this.gitDirs = { gitDir, commonDir };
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
    if (this.options.isAnyWindowVisible()) void this.refresh();
    this.retrySync();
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

  /**
   * The backend an installed Stella talks to. Until the window has configured the account service (configurePiRuntime),
   * a fresh install has none stored: the launcher's VITE_STELLA_BACKEND_URL answers meanwhile, so the release check,
   * the floor and a hotfix for a window that never loads still reach the backend at start.
   */
  private backendUrl(): string | null {
    if (!this.options.installed || this.linkedCheckout !== false) return null;
    return this.options.getBackendUrl() ?? launcherBackendUrl();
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

  dispose() {
    this.plainUpdater?.dispose();
    this.life.abort();
    this.auto.stop();
    this.preparer.dispose();
    this.options.systemIdle?.dispose();
    this.options.userOccupied?.dispose();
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

  // One Update for everything waiting: every draft no other draft already holds, interface changes first and those
  // that restart Stella last (a restart ends this run of the loop; what is left is offered again), then a waiting
  // version. A draft made stale by one before it is rebased by its task, as its own Update would, and then goes in.
  async applyAll(): Promise<AppSourceActionResult> {
    const localApproval = this.offeredAccountTarget;
    const waiting = this.state.waiting;
    const weight = (offer: AppSourceDraftOffer) =>
      (offer.stale ? 4 : 0) + (offer.restart ? 2 : 0) + (offer.interfaceOnly ? 0 : 1);
    const drafts = waiting
      .filter(
        (offer): offer is AppSourceDraftOffer =>
          offer.kind === "draft" && !offer.includedIn && !offer.adding && !offer.taskRunning && !offer.problem,
      )
      .sort((a, b) => weight(a) - weight(b));
    const version = waiting.find(
      (offer): offer is Extract<AppSourceWaiting, { kind: "version" }> => offer.kind === "version" && !offer.adding,
    );
    if (drafts.length === 0 && !version) return { ok: false, error: "Nothing is waiting.", reason: "nothing" };
    let background = false;
    let failed: AppSourceActionResult | null = null;
    const stale: StaleDraft[] = [];
    for (const draft of drafts) {
      if (this.disposed) return { ok: true, background: true };
      const result = await this.applyDraft(draft.name, stale);
      if (!result.ok && result.reason !== "nothing") {
        failed = result;
        break;
      }
      if (result.ok && result.background) background = true;
    }
    failed = (await this.handOverStale(stale)) ?? failed;
    if (failed) return failed;
    if (version && !this.disposed) {
      const result = version.draft ? await this.applyDraft(version.draft) : await this.applyUpstream(localApproval);
      if (!result.ok && result.reason !== "nothing") return result;
      if (result.ok && result.background) background = true;
    }
    return { ok: true, ...(background ? { background: true } : {}) };
  }

  /** Update, pressed while updates wait for nobody to be at the computer: those go in now. */
  async applyIdle(): Promise<AppSourceActionResult> {
    // Only what is still offered: a wait whose change went in, was replaced or is gone is dropped first, not pressed.
    this.options.log("app-source.apply-idle-pressed", {});
    this.pruneWaits();
    const isVersion = (what: string) => !what.startsWith("draft:") && !what.startsWith("account:");
    const localApproval = this.offeredAccountTarget;
    const waits = [...this.waits].filter(([, wait]) => wait.idle);
    // Don't batch a new approval into an unrelated idle action or substitute a newer tip.
    const approval = waits.find(([, wait]) => wait.on === "approval");
    if (approval) {
      if (this.idleTarget(approval[0], approval[1].key)?.kind !== "account") {
        return { ok: false, reason: "gone", error: "This change is no longer waiting." };
      }
      return this.applyAccountNow(this.accountChange);
    }
    const changes = waits.filter(([what]) => !isVersion(what));
    // The user's own changes first: the drafts among them that need a task are handed over together before a version,
    // which may relaunch Stella.
    const idle = [...changes, ...waits.filter(([what]) => isVersion(what))];
    const stale: StaleDraft[] = [];
    let background = false;
    // The first may relaunch Stella: a version behind it is remembered as asked for, so it goes in after that too.
    const version = this.offeredVersion;
    if (idle.length > 1 && version && idle.some(([what]) => what.startsWith("version:"))) {
      await this.want({ kind: "version", version, from: null, at: Date.now() }).catch(() => "unsaved" as const);
    }
    let failed: AppSourceActionResult | null = null;
    for (const [index, [what, wait]] of idle.entries()) {
      if (this.disposed) return { ok: true, background: true };
      if (index === changes.length) {
        failed = await this.handOverStale(stale);
        if (failed) return failed;
      }
      const target = this.idleTarget(what, wait.key);
      if (!target) {
        this.dropWait(what, "nothing-offered");
        continue;
      }
      const result =
        target.kind === "account"
          ? await this.applyAccountNow(this.accountChange)
          : target.kind === "draft"
            ? await this.applyDraft(target.name, stale)
            : await this.applyUpstream(localApproval);
      // Gone meanwhile (taken in another way, removed, replaced): nothing is left to put in, so nothing to say.
      if (!result.ok && result.reason === "gone") {
        this.dropWait(what, "gone");
        continue;
      }
      if (!result.ok && result.reason !== "nothing") {
        failed = result;
        break;
      }
      if (result.ok && result.background) background = true;
    }
    failed = (await this.handOverStale(stale)) ?? failed;
    if (failed) return failed;
    return { ok: true, ...(background ? { background: true } : {}) };
  }

  /**
   * What an idle wait puts in, by the candidate that waits (`key`), not by parsing its label: a draft candidate's key is
   * its sha (with the version it waits on for one made on an older version), never a draft name. Null once nothing
   * waiting matches it any more.
   */
  private idleTarget(what: string, key: string): { kind: "draft"; name: string } | { kind: "account" } | { kind: "version" } | null {
    if (what.startsWith("account:")) {
      const change = this.accountChange;
      return change && key === `account:${change.head}:${change.tip}` ? { kind: "account" } : null;
    }
    if (what.startsWith("draft:")) {
      if (key.startsWith("wanted:")) {
        const name = what.slice("draft:".length);
        return this.intent?.wanted.some((entry) => entry.kind === "draft" && entry.name === name) ? { kind: "draft", name } : null;
      }
      const offer = this.state.waiting.find(
        (entry): entry is AppSourceDraftOffer => entry.kind === "draft" && this.draftAutoKey(entry) === key,
      );
      return offer ? { kind: "draft", name: offer.name } : null;
    }
    const draft = this.state.waiting.find((offer) => offer.kind === "version")?.draft;
    return draft ? { kind: "draft", name: draft } : { kind: "version" };
  }

  private dropWait(what: string, why: string) {
    const wait = this.waits.get(what);
    if (!wait) return;
    this.waits.delete(what);
    this.options.log("app-source.update-wait-dropped", { what, why, waitedMs: Date.now() - wait.since });
    this.publish(this.state);
  }

  private async applyAccountNow(change: AppSourceService["accountChange"]): Promise<AppSourceActionResult> {
    const record = change ? await this.preparer.peek(change.head, change.tip) : null;
    if (!change) return { ok: true, background: true };
    return await this.exclusive((cwd) => this.takeAccount(cwd, change, record?.to ?? null, true));
  }

  /** Hands the drafts a press left for a task to one task, all together. What went wrong, or null. */
  private async handOverStale(stale: StaleDraft[]): Promise<AppSourceActionResult | null> {
    const drafts = stale.splice(0);
    if (drafts.length === 0 || this.disposed) return null;
    const result = await this.exclusive((cwd) => this.dispatchStale(cwd, drafts));
    return result.ok ? null : result;
  }

  async applyDraft(name: string, collect?: StaleDraft[]): Promise<AppSourceActionResult> {
    // From a release slot the checkout first catches up with the running release, so the draft goes onto it.
    if (this.plainUpdater?.runsFromSlot) await this.plainUpdater.syncedSource();
    const result = await this.exclusive((cwd) =>
      this.takeDraft(
        cwd,
        name,
        isUpdateDraft(name) ? (to) => this.noteVersionIn(cwd, to) : undefined,
        undefined,
        undefined,
        undefined,
        collect,
      ),
    );
    // Gone (taken another way, removed, replaced): what still offers it is out of date, so the window catches up now.
    if (!result.ok && result.reason === "gone") void this.refresh();
    // Update was pressed while something passing held it (a reply, a swap finishing, the draft just changed): keep
    // the wish and put it in as soon as it can go, rather than refusing a press the user can only repeat.
    if (result.ok || result.reason !== "in-progress" || !this.options.installed) return result;
    const kept = await this.want({ kind: "draft", name, at: Date.now() }).catch(() => "unsaved" as const);
    if (kept !== "saved") return result;
    void this.noteRefused(`wanted:draft:${name}`);
    this.options.log("app-source.draft-wanted", { draft: name, why: result.error.slice(0, 200) });
    void this.refresh();
    return { ok: true, background: true };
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

  private async takeDraft(
    cwd: string,
    name: string,
    after?: (to: string) => Promise<void>,
    checked?: string,
    recheck?: Recheck,
    automatic?: Wanted,
    collect?: StaleDraft[],
  ) {
    if (!isDraftName(name)) throw new PlainFailure("gone", "Unknown draft.");
    // From a release slot, a draft goes only onto the checkout of the release running (or one built on it): on an older
    // checkout it would put that older Stella under the change. Held until the syncer has brought it along.
    const along = (await this.plainUpdater?.sourceAtRunning()) ?? { ok: true as const };
    if (!along.ok) {
      throw new PlainFailure("in-progress", `Stella is still bringing its source up to the version running (${along.why}); the change goes in once it has.`);
    }
    const ref = `${DRAFT_REF_PREFIX}${name}`;
    const [worktrees, found] = await Promise.all([
      this.listWorktreesFast(cwd),
      gitRaw(cwd, ["log", "-1", "--format=%H%x00%s", `${ref}^{commit}`, "--"]),
    ]);
    if (worktrees.some((tree) => tree.branch === ref)) {
      throw new PlainFailure("in-progress", `The draft "${name}" is still being worked on.`);
    }
    if (found.code !== 0) {
      const exists = await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      if (exists.code !== 0 && !exists.stderr.trim()) throw new PlainFailure("gone", `The draft "${name}" no longer exists.`);
      throw new Error(found.stderr.trim() || `git rev-parse ${ref} failed`);
    }
    const [now = "", subject = ""] = found.stdout.trim().split("\0");
    if (!now) {
      throw new Error(`git rev-parse ${ref} failed`);
    }
    if (checked !== undefined && checked !== now) {
      throw new PlainFailure("in-progress", `The draft "${name}" changed while it was being checked.`);
    }
    const tip = checked ?? now;
    const unasked = recheck !== undefined && automatic === undefined;
    if (unasked) {
      if (await this.userApplies(cwd, name)) {
        throw new PlainFailure("nothing", `The draft "${name}" is an Undo the user applies themselves.`);
      }
      if (await this.rejectionOf(cwd, tip)) {
        throw new PlainFailure("nothing", `The window refused the draft "${name}" at this commit; it waits for a fix or Update.`);
      }
    }
    const named = isRemoteMergeDraft(name) ? await this.readMergedChange(cwd, name) : null;
    return await this.take(cwd, {
      kind: "draft",
      ref,
      tip,
      emptyMessage: "That change is already in this version.",
      subject,
      trustIdenticalTree: false,
      ...(collect ? { collect } : {}),
      pendingDraft: name,
      pendingDraftExists: true,
      ...(recheck ? { recheck } : {}),
      ...(unasked ? { withoutTask: true, automatic: { kind: "draft" as const, name, at: Date.now(), auto: true as const } } : {}),
      receipt: { draft: name, draftTip: tip, ...(named ? { change: named } : {}) },
      settle: async (to) => {
        await this.shareTaskMerge(name, to);
        await after?.(to);
      },
      wanted: { kind: "draft", name, at: Date.now() },
      ...(automatic ? { automatic } : {}),
    });
  }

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

  private async rejectionOf(cwd: string, sha: string): Promise<string | null> {
    const cached = this.rejected.get(sha);
    if (cached !== undefined) return cached;
    if (!/^[0-9a-f]{40,64}$/.test(sha)) return null;
    const text = await fs
      .readFile(path.join(await this.commonDir(cwd), REJECTED_DIR, sha), "utf8")
      .catch(() => null);
    const [message = ""] = (text ?? "").split("\n");
    if (text !== null) this.rejected.set(sha, message || rejectionKey("windowCouldNotShow"));
    return text === null ? null : this.rejected.get(sha)!;
  }

  private async rememberRejection(cwd: string, sha: string, problem: RejectionProblem) {
    const message = rejectionKey(problem);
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

  /** True when every commit sha has that head lacks is a merge: all it would bring is how an old merge was resolved. */
  private async bringsOnlyMerges(cwd: string, head: string, sha: string) {
    const own = await gitRaw(cwd, ["rev-list", "--no-merges", "--max-count=1", sha, "--not", head]);
    return own.code === 0 && own.stdout.trim() === "";
  }

  /**
   * Retires Stella's own merge drafts (update-*, merge-*) that the checkout already went past: everything they
   * merged is in HEAD by now, so all they hold is an outdated merge of it (its tip stays kept for a month). Left alone they would be prepared on
   * every refresh, and under the release ratchet their older upstream base was refused, forever.
   */
  private async dropSupersededDrafts(cwd: string, found: Array<{ name: string; sha: string }>) {
    const merging = (await this.mergeRecord(cwd))?.draft;
    const wanted = new Set(
      (await this.loadIntent()).wanted.flatMap((entry) =>
        entry.kind === "draft" ? [entry.name] : entry.kind === "version" ? [mergeDraftName(entry.version)] : [],
      ),
    );
    for (const { name, sha } of found) {
      if (name === merging || wanted.has(name)) continue;
      if (await this.retireDraft(cwd, name, sha)) {
        this.options.log("app-source.draft-superseded", { draft: name, tip: sha.slice(0, 12) });
      }
    }
  }

  /** Kept under refs/stella/kept-drafts for a month first: its only unique content can be how a merge was resolved. */
  private async retireDraft(cwd: string, name: string, sha: string) {
    const kept = await this.keepDraftTip(cwd, name, sha).then(
      () => true,
      () => false,
    );
    return kept && (await this.dropDraftBranch(cwd, name, sha));
  }

  /**
   * Where the whole change of a draft made on an older version already is (alreadyInVersion), undefined while that is
   * being looked up. The lookup runs beside the refresh, which comes again once it is known.
   */
  private inVersion(cwd: string, head: string, sha: string): { version: string | null } | undefined {
    const key = `${head}:${sha}`;
    const known = this.inVersionCache.get(key);
    if (known) return known === "looking" ? undefined : known;
    if (this.inVersionCache.size >= 64) this.inVersionCache.clear();
    this.inVersionCache.set(key, "looking");
    void alreadyInVersion(cwd, head, sha)
      .catch((error: unknown) => {
        this.options.log("app-source.draft-in-version-failed", { tip: sha.slice(0, 12), message: errorMessage(error) });
        return null;
      })
      .then((version) => {
        this.inVersionCache.set(key, { version });
        if (!this.disposed) void this.refresh();
      });
    return undefined;
  }

  /** A draft whose change is already in this version has nothing to put in: retired quietly, no task and no offer. */
  private async retireInVersion(cwd: string, name: string, sha: string, version: string) {
    const agentId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, name);
    if (agentId && (await this.agentRunning({ conversationId: "", threadId: agentId })) === true) return false;
    if (holdsDraft(await this.mergeRecord(cwd), name)) return false;
    if (!(await this.retireDraft(cwd, name, sha))) return false;
    this.options.log("app-source.draft-already-in", { draft: name, tip: sha.slice(0, 12), version: version.slice(0, 12) });
    return true;
  }

  private async pruneRejections(cwd: string, tips: Set<string>) {
    const dir = path.join(await this.commonDir(cwd), REJECTED_DIR);
    for (const sha of await fs.readdir(dir).catch(() => [] as string[])) {
      if (tips.has(sha)) continue;
      this.rejected.delete(sha);
      await fs.rm(path.join(dir, sha), { force: true }).catch(() => undefined);
    }
  }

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
        restart: cls.mode === "restart" && !this.options.handoff?.allows(sha, cls),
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
      ...(rejected ? { problem: rejectionText(rejected) } : {}),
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
      if (tree === headTree) {
        this.options.log("app-source.undo-already-done", { sha: sha.slice(0, 12) });
        return;
      }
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
            // Undo and its Update are pressed in Notifications: neither brings the toast back.
            if (arrived.sha === sha && arrived.revert === undefined) {
              arrived.revert = revert;
              arrived.quiet = true;
            } else if (arrived.revert === sha) {
              arrived.sha = revert;
              delete arrived.revert;
              arrived.quiet = true;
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

  private async takeAccount(
    cwd: string,
    change: NonNullable<AppSourceService["accountChange"]>,
    approved: string | false | null,
    asked = false,
  ) {
    if (!this.forkBranch) throw new PlainFailure("not-ready", "Your other computers' changes aren't fetched yet.");
    const ref = `${FORK_REF_PREFIX}${this.forkBranch}`;
    const tip = change.tip;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    if (head !== change.head || await git(cwd, ["rev-parse", "--verify", ref]) !== tip) {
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
      ...(asked ? { localApproval: `${head}:${tip}` } : { recheck: "moment" as const }),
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

  /** Whether upstream updates take the plain path now (an install with no changes of its own); cached briefly. */
  private async onPlainPath(): Promise<boolean> {
    const plain = this.plainUpdater;
    if (!plain) return false;
    const cached = this.plainVerdict;
    if (cached && Date.now() - cached.at < PLAIN_VERDICT_MS) return cached.plain;
    const verdict = await plain.plain().catch(() => false);
    this.plainVerdict = { plain: verdict, at: Date.now() };
    // A draft or fork landed before the slot did. The merge path now needs the branch and its release notes.
    if (!verdict && this.deferredUpstream) {
      this.deferredUpstream = null;
      this.wantSync("published");
    }
    return verdict;
  }

  /**
   * The plain path's Update: the staged finished release goes in without git, packages or a build. Serialized with
   * every other action, but never gated on the checkout (a locked or broken .git doesn't stop it).
   */
  private applyPlain(auto: boolean): Promise<AppSourceActionResult> {
    const plain = this.plainUpdater!;
    const offer = plain.offered();
    if (!offer?.staged) return Promise.resolve({ ok: false, reason: "not-ready", error: "The next update isn't ready yet." });
    const run = this.queue.then(async (): Promise<AppSourceActionResult> => {
      if (this.disposed) return { ok: false, error: "Stella is closing.", reason: "in-progress" };
      this.setBusy(true);
      try {
        const done = await plain.apply({ auto, preparedCommit: offer.commit });
        if (done.mode === "runtime" && done.from) {
          await this.recordApplied(this.options.stellaAppDir, done.from, done.to, { source: "upstream", version: done.to, automatic: auto }, "runtime");
        }
        this.options.log("app-source.plain-applied", { to: done.to.slice(0, 12), mode: done.mode, files: done.files, auto });
        return { ok: true };
      } catch (error) {
        if (!(error instanceof ActivationFailed && error.stage === "busy")) this.options.log("app-source.plain-apply-failed", { message: errorMessage(error), auto });
        const reason: AppSourceFailure = error instanceof ActivationFailed && error.stage === "busy" ? "in-progress" : error instanceof PlainUpdateRefused && error.why === "nothing" ? "nothing" : error instanceof PlainUpdateRefused && error.why === "data-newer" ? "data-newer" : "unexpected";
        return { ok: false, error: errorMessage(error), reason };
      } finally {
        if (!this.disposed && !this.relaunching) {
          this.busy = false;
          this.plainVerdict = null;
          void this.refresh();
        }
      }
    });
    this.queue = run;
    return run;
  }

  async applyUpstream(localApproval = this.offeredAccountTarget): Promise<AppSourceActionResult> {
    if (this.plainUpdater && (await this.onPlainPath())) {
      if (this.plainUpdater.offered()) return this.applyPlain(false);
      // From a release slot only a finished release can go in: moving the checkout wouldn't change what starts.
      if (this.plainUpdater.runsFromSlot) return { ok: false, error: "No update is available.", reason: "nothing" };
    }
    const version = this.offeredVersion;
    const result = await this.exclusive((cwd) => this.startUpstream(cwd, false, localApproval));
    if (!result.ok && version && result.reason !== "nothing" && !RETRYABLE.has(result.reason ?? "unexpected")) {
      this.options.onUpdateFailed?.(version, updateFailureCause(result.reason));
    }
    return result;
  }

  private async startUpstream(cwd: string, auto: boolean, localApproval?: string | null) {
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
    return await this.takeUpstream(cwd, version, auto ? { wanted, approved: false } : { localApproval });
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
    await this.assertReleaseGate(cwd, head, tip, "take");
    const prepared = await this.preparer.recordFor(head, tip);
    const account = source.kind === "remote" || (source.kind === "upstream" && source.ref !== UPSTREAM_REF);
    const unasked = account && source.localApproval !== `${head}:${tip}`;
    if (unasked && !prepared?.verifiedMerge && !prepared?.verifiedChange) {
      throw new PlainFailure("nothing", "This change needs Update on this computer.");
    }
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
    // Taken unasked, a change made on an older version goes in as the clean merge prepared and checked for it, like any
    // update; one that conflicts waits for the person, whose Update hands it to its task.
    if (source.withoutTask && plan.kind === "conflict") {
      throw new PlainFailure("nothing", "It conflicts with the current version, so it waits for Update.");
    }
    let to = plan.kind === "fast-forward" ? plan.tip : "";
    const handOff = async (merging: Extract<UpdatePlan, { kind: "clean" | "conflict" }>, gateOutput?: string) => {
      if (source.withoutTask) {
        throw new PlainFailure("nothing", "It doesn't merge cleanly with the current version, so it waits for Update.");
      }
      if (!source.brief) {
        if (!this.automaticAllowed(source.automatic ?? source.wanted)) throw new AutomaticOff();
        const draft: StaleDraft = { name: source.pendingDraft, plan: merging, ...(gateOutput !== undefined ? { gateOutput } : {}) };
        if (!source.collect) return await this.dispatchStale(cwd, [draft]);
        source.collect.push(draft);
        return { background: true as const };
      }
      const changes =
        source.kind === "upstream"
          ? await this.ownChanges(cwd, merging, head).catch((error: unknown) => {
              this.options.log("app-source.own-changes-failed", { message: errorMessage(error) });
              return [];
            })
          : undefined;
      return await this.dispatchMerge(cwd, source, source.brief(merging, head, gateOutput, changes));
    };
    if (plan.kind === "conflict" && !prepared?.to) {
      return await handOff(plan);
    }
    if (plan.kind !== "fast-forward" && prepared?.to) {
      to = prepared.to;
      if (prepared.gate && !prepared.gate.ok) {
        return await handOff(plan, prepared.gate.output);
      }
    } else if (plan.kind === "clean") {
      // Without a prepared merge the gate below builds on demand, before swapIn. Check
      // the merged tree first, before even minting a throwaway commit on every retry.
      if (this.options.handoff) await this.classifyForApply(cwd, head, plan.tree);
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
          { release: source.kind === "upstream" },
        );
        this.mark("gate");
        if (!gate.ok) {
          return await handOff(plan, gate.output);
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
          requireProof: Boolean(unasked),
          wanted: source.kind === "upstream" ? source.wanted : undefined,
          label: `${source.kind}:${source.pendingDraft || to.slice(0, 12)}`,
          automatic: source.automatic ?? source.wanted,
          applied: {
            source: source.kind,
            ...(source.kind === "draft" ? { draft: source.pendingDraft } : {}),
            ...(source.version ? { version: source.version } : {}),
            ...((source.change ?? source.receipt?.change) ? { change: source.change ?? source.receipt?.change } : {}),
            automatic:
              source.withoutTask === true ||
              [source.wanted, source.automatic].some((entry) => entry?.kind === "version" && entry.auto === true),
          },
        },
      );
      if (!this.disposed) await this.forgetRejection(cwd, tip);
    } catch (error) {
      if (!this.disposed && error instanceof RendererRejected) {
        await this.rememberRejection(cwd, tip, error.problem);
        if (source.kind === "draft") await this.tellItsTask(cwd, source.pendingDraft, tip, error.detail);
        await this.forgetRefusal(cwd);
      }
      if (!this.disposed && error instanceof RuntimeWouldNotStart && source.kind === "draft" && source.pendingDraft) {
        // Not tried again at this commit: the same tree fails the same way. Its task hears why, and can fix it.
        await this.rememberRejection(cwd, tip, "runtimeWouldNotStart");
        await this.tellItsTask(cwd, source.pendingDraft, tip, error.output, {
          note: unstartedDraftNote(source.pendingDraft, error.output, false),
          stellaDrafts: true,
        });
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

  private async claimMergeTask(
    cwd: string,
    version: string,
    head: string,
  ): Promise<ReturnType<AppSourceService["mergeFor"]> | "waiting"> {
    const known = this.mergeFor(version, head);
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
        owner = "waiting";
        void this.fetchResult(version, result.sha);
      }
    }
    this.options.log("app-source.merge-task-claim", { version: version.slice(0, 12), owner });
    return owner;
  }

  /** The draft's state once no task holds it any more, or null while one does (or may). */
  private async freeDraft(cwd: string, name: string, current: MergeRecord | null, exists: boolean): Promise<DraftState | null> {
    let draft = await this.draftOf(cwd, name);
    const ownedByRecord = holdsDraft(current, name) && current?.agent != null;
    if (draft.state === "worktree") {
      const owner = await this.draftOwner(cwd, name, current);
      const running = owner ? await this.agentRunning(owner) : null;
      const idleMs = running === null && !ownedByRecord ? await this.draftIdleMs(draft.path) : null;
      if (running !== false && !(idleMs !== null && idleMs >= MERGE_WAIT_MS)) {
        this.options.log("app-source.merge-draft-kept", {
          draft: name,
          reason: running === true ? "working" : ownedByRecord ? "task-unreachable" : owner ? "task-unknown" : "owner-unknown",
          ...(idleMs !== null ? { idleMs: Math.round(idleMs) } : {}),
        });
        return null;
      }
      const kept = await this.setDraftFolderAside(cwd, name, draft.path);
      this.options.log("app-source.orphaned-draft-dropped", {
        draft: name,
        why: running === false ? "task-ended" : "untouched",
        kept,
      });
      draft = await this.draftOf(cwd, name);
      if (draft.state === "ready" && !exists && draft.tip === (await git(cwd, ["rev-parse", "HEAD"]))) {
        if (await this.dropDraftBranch(cwd, name, draft.tip)) draft = { state: "none" };
      }
    } else if (ownedByRecord && draft.state === "none" && current) {
      if ((await this.agentRunning(current.agent!)) !== false) {
        this.options.log("app-source.merge-draft-kept", { draft: name, reason: "starting" });
        return null;
      }
    } else if (holdsDraft(current, name) && current?.agent === null && Date.now() - current.since < MERGE_START_GRACE_MS) {
      this.options.log("app-source.merge-draft-kept", { draft: name, reason: "dispatching" });
      return null;
    }
    return draft;
  }

  /**
   * Brings drafts made on older versions up to date, all in one task: they meet the same version, and each other. One
   * already busy with others gets these too. A draft whose change turns out to be in this version already needs none.
   */
  private async dispatchStale(cwd: string, drafts: StaleDraft[]): Promise<{ background: true }> {
    const dispatch = this.options.dispatchAgentBrief;
    if (!dispatch) {
      throw new PlainFailure("not-ready", "Stella isn't ready to make that change yet.");
    }
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const before = await this.mergeRecord(cwd);
    const busy = before?.from === "draft" && before.agent && (await this.agentRunning(before.agent)) === true ? before.agent : null;
    const handed: StaleDraft[] = [];
    for (const entry of drafts) {
      const { name } = entry;
      if (busy && holdsDraft(before, name)) continue;
      const draft = await this.freeDraft(cwd, name, before, true);
      if (!draft || !("tip" in draft)) continue;
      // Another draft of the same press may have moved the checkout since this one was looked at.
      const plan = await classifyUpdate(cwd, head, draft.tip);
      // It fits again by itself: nothing for a task to do, and it goes in like any other change.
      if (plan.kind === "none" || plan.kind === "fast-forward" || (plan.kind === "clean" && entry.gateOutput === undefined)) continue;
      if (!isStellaDraft(name) && !(await this.userApplies(cwd, name))) {
        const version = await alreadyInVersion(cwd, head, draft.tip).catch(() => null);
        if (version && (await this.retireInVersion(cwd, name, draft.tip, version))) continue;
      }
      handed.push({ name, plan, ...(entry.gateOutput !== undefined && plan.kind === "clean" ? { gateOutput: entry.gateOutput } : {}) });
    }
    const members = handed.map(({ name, plan }): MergeMember => ({ draft: name, tip: plan.tip }));
    const [first, ...others] = members;
    if (!first) return { background: true };
    let agent: DispatchedAgent | null = null;
    let joined = false;
    if (before && busy) {
      joined =
        (await this.options
          .tellAgent?.(busy.threadId, `stale-drafts:${members.map((member) => member.tip.slice(0, 12)).join(",")}`, moreStaleDraftsNote(handed, head))
          .catch(() => false)) === true;
    }
    if (before && joined) {
      await this.setMerge(cwd, { ...before, since: Date.now(), others: [...(before.others ?? []), ...members] });
    } else {
      const record: MergeRecord = { ...first, from: "draft", since: Date.now(), agent, ...(others.length > 0 ? { others } : {}) };
      if (!(await this.setMerge(cwd, record))) {
        throw new PlainFailure("not-ready", "Couldn't record the merge on this computer.");
      }
      try {
        agent = await dispatch(staleDraftsBrief(handed, head));
      } catch (error) {
        await this.setMerge(cwd, before ?? null);
        throw error;
      }
      await this.setMerge(cwd, { ...record, since: Date.now(), agent });
    }
    this.options.log("app-source.brief-dispatched", {
      from: "draft",
      draft: members.map((member) => member.draft).join(","),
      ...(joined ? { joined: true } : {}),
    });
    for (const { draft } of members) await this.want({ kind: "draft", name: draft, at: Date.now() });
    return { background: true };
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
    const current = await this.mergeRecord(cwd);
    let draft = await this.freeDraft(cwd, name, current, source.pendingDraftExists);
    if (!draft) return { background: true };
    if (draft.state === "stale" && !source.pendingDraftExists) {
      await this.keepDraftTip(cwd, name, draft.tip);
      if (!(await this.dropDraftBranch(cwd, name, draft.tip))) {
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
      if (source.kind === "remote" && source.change) await this.saveMergedChange(cwd, name, source.change);
      const automatic = source.automatic ?? source.wanted;
      const stopped = () => {
        this.options.log("app-source.auto-update-stopped", { draft: name, at: "dispatch" });
        return new AutomaticOff();
      };
      if (!this.automaticAllowed(automatic)) throw stopped();
      const before = current;
      if (!(await this.setMerge(cwd, { draft: name, from: source.kind, tip: "tip" in draft ? draft.tip : "", since: Date.now(), agent: null }))) {
        throw new PlainFailure("not-ready", "Couldn't record the merge on this computer.");
      }
      try {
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
    if (source.wanted) await this.want(source.wanted, source.wantedFrom);
    return { background: true };
  }

  private async draftOf(cwd: string, name: string): Promise<DraftState> {
    const ref = `${DRAFT_REF_PREFIX}${name}`;
    const tree = (await listWorktrees(cwd)).find((entry) => entry.branch === ref);
    if (tree) return { state: "worktree", path: tree.path };
    const tip = (
      await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
    ).stdout.trim();
    if (!tip) return { state: "none" };
    return { state: (await isAncestor(cwd, "HEAD", tip)) ? "ready" : "stale", tip };
  }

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

  // The user's own commits the merge meets (those touching a conflicting file, or all of them when it's the build that
  // fails), each with the task that made it when Stella knows: the merge task reads why from there.
  private async ownChanges(
    cwd: string,
    plan: Extract<UpdatePlan, { kind: "clean" | "conflict" }>,
    head: string,
  ): Promise<OwnChange[]> {
    const files = plan.kind === "conflict" ? plan.conflicts.slice(0, 200) : [];
    const log = await gitRaw(cwd, [
      "log",
      "--no-merges",
      "-n12",
      "--format=%H%x00%s",
      `${plan.base}..${head}`,
      ...(files.length > 0 ? ["--", ...files] : []),
    ]);
    if (log.code !== 0) return [];
    const changes: OwnChange[] = [];
    for (const line of log.stdout.split("\n")) {
      const [sha, subject = ""] = line.split("\0");
      if (!sha || !SHA_PATTERN.test(sha)) continue;
      const threadId = (await this.changeOf(cwd, sha))?.agentId;
      changes.push({ sha, subject, ...(threadId ? { threadId } : {}) });
    }
    return changes;
  }

  // Only for personal offers whose worktree has already been removed. A status read caught
  // in a runtime change must not monopolize the auto-taker or the refresh loop. Defer on
  // transport errors/timeouts and ask the current worker again, never race the apply itself.
  private async draftTaskRunning(threadId: string): Promise<boolean> {
    if (!this.options.agentRunning) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const running = await Promise.race([
        this.options.agentRunning({ conversationId: "", threadId }, "finished-draft"),
        new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), AUTO_UPDATE_POLL_MS); }),
      ]);
      return running === true;
    } catch {
      return true;
    } finally {
      clearTimeout(timer);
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
    const write = this.mergeWrites.then(async () => writeMergeRecord(await this.commonDir(cwd), record));
    this.mergeWrites = write.catch(() => undefined);
    return await write.then(
      () => true,
      (error: unknown) => {
        this.options.log("app-source.merge-record-failed", { message: errorMessage(error) });
        return false;
      },
    );
  }

  private async draftOwner(cwd: string, name: string, record: MergeRecord | null): Promise<DispatchedAgent | null> {
    if (record?.agent && holdsDraft(record, name)) return record.agent;
    const threadId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, name);
    return threadId ? { conversationId: "", threadId } : null;
  }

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

  private async keepDraftTip(cwd: string, name: string, tip: string) {
    const now = Date.now();
    const kept = await gitRaw(cwd, ["update-ref", `${KEPT_DRAFTS_PREFIX}${name}/${now}`, tip]);
    if (kept.code !== 0) {
      this.options.log("app-source.draft-keep-failed", { draft: name, message: kept.stderr.trim() });
      throw new PlainFailure("not-ready", `Couldn't keep the leftover draft "${name}", so it was left as it is.`);
    }
    await this.pruneKeptDrafts(cwd, now);
  }

  private async setDraftFolderAside(cwd: string, name: string, dir: string) {
    const now = Date.now();
    const target = path.join(path.dirname(dir), KEPT_DRAFT_FOLDERS, `${name}-${now}`);
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      const head = await git(dir, ["rev-parse", "HEAD"]);
      await git(dir, ["update-ref", "--no-deref", "-m", "Stella: set aside, its task ended", "HEAD", head]);
      const moved = await gitRaw(cwd, ["worktree", "move", dir, target]);
      if (moved.code !== 0) {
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

  // A file nobody committed in the checkout (a task's scratch script written by a relative path, say) is part of no
  // version, yet the launcher refuses to sign while one is there, so every update and draft would be taken back on
  // it, again and again. Move such files under <git common dir>/stella-set-aside/<time>/ before a move (kept: sweepSetAside).
  private async setStraysAside(cwd: string) {
    const listed = await gitRaw(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (listed.code !== 0) return;
    // A nested repository is listed whole as "dir/": it is someone's work with history of its own, not a stray.
    const all = listed.stdout.split("\0").filter(Boolean);
    const strays = all.filter((file) => !file.endsWith("/"));
    const nested = all.filter((file) => file.endsWith("/"));
    if (nested.length > 0) this.options.log("app-source.strays-left", { repos: nested.slice(0, 3).join(", ") });
    if (strays.length === 0) return;
    const now = Date.now();
    const root = path.join(await this.commonDir(cwd), SET_ASIDE_DIR);
    const target = path.join(root, String(now));
    const moved: string[] = [];
    const left: string[] = [];
    for (const file of strays) {
      const to = path.join(target, file);
      try {
        await fs.mkdir(path.dirname(to), { recursive: true });
        await fs.rename(path.join(cwd, file), to);
        moved.push(file);
      } catch (error) {
        left.push(`${file}: ${errorMessage(error)}`);
      }
    }
    this.options.log("app-source.strays-set-aside", {
      files: moved.length,
      shown: moved.slice(0, 5).join(", "),
      to: target,
      ...(left.length > 0 ? { left: left.length, failed: left.slice(0, 3).join("; ") } : {}),
    });
    await sweepSetAside(root, now);
  }

  // Another ready draft that already holds this one (a draft built on top of it): putting that one in brings this
  // one too, so this one isn't offered on its own. Equal tips: the first name keeps the offer.
  private async includingDraft(cwd: string, draft: FoundDraft, drafts: FoundDraft[]) {
    if (draft.stale) return undefined;
    for (const other of drafts) {
      if (other.name === draft.name || other.stale || other.problem || other.userApplies) continue;
      if (other.sha === draft.sha ? other.name < draft.name : await this.isAncestorCached(cwd, draft.sha, other.sha)) {
        return other.name;
      }
    }
    return undefined;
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
  ): Promise<{ record: MergeRecord; status: MergeStatus; open: Set<string> } | null> {
    const saved = await this.mergeRecord(cwd);
    if (!saved) {
      await this.releaseOrphanTasks(cwd, worktreeBranches, knownRefs);
      return null;
    }
    const now = Date.now();
    const record = saved.since > now ? { ...saved, since: now } : saved;
    if (record !== saved) await this.setMerge(cwd, record);
    if (this.mergeDoneSeen?.record !== record) this.mergeDoneSeen = { record, at: new Map() };
    const doneAt = this.mergeDoneSeen.at;
    let running: Promise<boolean | null> | undefined;
    const agent = record.agent;
    const members = await Promise.all(
      mergeMembers(record).map(async (member) => {
        const ref = `${DRAFT_REF_PREFIX}${member.draft}`;
        const tip =
          knownRefs
            ? (knownRefs.get(ref)?.sha ?? null)
            : (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).stdout.trim() || null;
        const worktree = worktreeBranches.has(ref);
        // A draft whose task found nothing this version lacks ends on this version itself: done, with nothing to put in.
        if (record.from === "draft" && !worktree && tip !== null && (await this.isAncestorCached(cwd, tip, head))) {
          return { draft: member.draft, worktree, status: "ready" as const, emptied: tip };
        }
        const descendsFromHead = tip !== null && (await this.isAncestorCached(cwd, head, tip));
        const settledByGit = !worktree && tip !== null && (descendsFromHead || record.from !== "draft" || tip !== member.tip);
        if (!worktree && tip !== null && descendsFromHead) {
          if (!doneAt.has(member.draft)) doneAt.set(member.draft, now);
        } else {
          doneAt.delete(member.draft);
        }
        const status = classifyMerge(
          { ...member, from: record.from, since: record.since, agent },
          {
            worktree,
            tip,
            descendsFromHead,
            offered: offered(member.draft),
            agentRunning: agent && !settledByGit ? await (running ??= this.agentRunning(agent)) : null,
            doneFor: now - (doneAt.get(member.draft) ?? now),
            now,
          },
        );
        return { draft: member.draft, worktree, status, emptied: null };
      }),
    );
    const status = combinedStatus(members.map((member) => member.status));
    const worktree = members.some((member) => member.worktree);
    const open = new Set(members.filter((member) => isMerging(member.status)).map((member) => member.draft));
    if (isMerging(status) && this.mergeSettledNoted === record) this.mergeSettledNoted = null;
    if (!isMerging(status) && this.merge === record && this.mergeSettledNoted !== record) {
      this.options.log("app-source.merge-settled", {
        draft: members.map((member) => member.draft).join(","),
        status,
        ms: Date.now() - record.since,
        ...(worktree ? { folderKept: true } : {}),
      });
      const released =
        record.from !== "upstream" || status === "ready" || ((await this.dropAutoWanted()) && (await this.releaseEndedTask(record)));
      if (released && this.merge === record) {
        if (worktree) {
          this.mergeSettledNoted = record;
        } else {
          await this.setMerge(cwd, null);
          // Only now: a later draft of the same task may have been rebased onto one of these.
          for (const member of members) if (member.emptied) await this.dropDraftBranch(cwd, member.draft, member.emptied);
        }
      }
    }
    return { record, status, open };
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
    const requestedAt = performance.now();
    // Outside any child scope, whoever asked (an auto-apply can be started from inside an update prepare's): the action
    // pauses that prepare, which ends its scope and every process started in it, the action's own included.
    const result = outsideChildScope(() => this.queue.then(async (): Promise<AppSourceActionResult> => {
      if (this.disposed) {
        const gone = new PlainFailure("in-progress", "Stella changed version meanwhile. This is tried again on the new version.");
        return { ok: false, error: gone.message, ...failureOf(gone) };
      }
      this.timeline = { startedAt: requestedAt, last: requestedAt, steps: [] };
      await this.waitForRecording();
      this.mark("queued");
      this.setBusy(true);
      this.preparer.pause();
      try {
        if (!(await this.settleApply(this.options.stellaAppDir, false))) {
          throw new PlainFailure("in-progress", "The last change is still being finished. It's tried again shortly.");
        }
        await this.options.beforeAction?.(this.options.stellaAppDir);
        this.mark("verify");
        const outcome = await task(this.options.stellaAppDir);
        if (this.disposed) {
          this.logTimeline("disposed");
          return { ok: true, ...(outcome ?? {}) };
        }
        this.pushToFork();
        this.logTimeline(outcome ? "background" : "applied");
        return { ok: true, ...(outcome ?? {}) };
      } catch (error) {
        if (!(error instanceof PlainFailure && error.reason === "in-progress")) {
          this.options.log("app-source.action-failed", { message: errorMessage(error) });
          this.logTimeline("failed");
        }
        return { ok: false, error: errorMessage(error), ...failureOf(error) };
      } finally {
        this.timeline = null;
        if (!this.disposed) {
          // Not busy any more only together with what is on offer now: publishing the old offers first would show
          // the one that just went in, with its Update, until the refresh lands.
          this.busy = false;
          this.preparer.resume();
          void this.refresh().finally(() => {
            if (!this.disposed && !this.busy && this.state.busy) this.publish({ ...this.state, busy: false });
          });
        }
      }
    }));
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

  private async checkRuntimeQuiet() {
    const why = await this.momentPassed("moment", "runtime");
    if (why) throw new ActivationFailed("busy", why);
  }

  private async checkHandoff(automatic: Disturbs | null) {
    const why = automatic ? await this.momentPassed("moment", automatic) : await this.activeHostActivityReason();
    if (why) throw new ActivationFailed("busy", why);
    if (await this.replyArriving(false)) throw new ActivationFailed("busy", "Stella is still answering.");
    await requireIdleRuntime(this.options.live);
  }

  /**
   * Where the running runtime reads its extensions, when this updater may put new ones there: the checkout itself (a
   * move already rewrote them) or a worker tree this updater wrote. A release slot or a packaged app is not written to
   * in place; null then, and the update replaces the worker instead.
   */
  private liveExtensionsDir(cwd: string, workerTrees: string): { root: string; write: boolean } | null {
    if (!this.options.live.reloadExtensions) return null;
    const active = this.options.live.activeRuntimeDir();
    if (!active) return null;
    const root = path.resolve(active);
    if (root === path.resolve(cwd)) return { root, write: false };
    if (root.startsWith(path.resolve(workerTrees) + path.sep)) return { root, write: true };
    return null;
  }

  /** Puts `commit`'s runtime extensions where the running runtime reads them and has it load them again; throws (nothing changed in the runtime) when it can't. */
  private async reloadLiveExtensions(cwd: string, commit: string, dir: { root: string; write: boolean }, paths: string[]) {
    const startedAt = performance.now();
    const written = dir.write ? await syncRuntimeExtensions(cwd, commit, dir.root) : null;
    const result: ExtensionsReload = await this.options.live.reloadExtensions!(paths).catch((error: unknown) => ({
      mode: "declined" as const,
      reason: errorMessage(error),
    }));
    const expected = path.join(dir.root, "packages", "runtime", "extensions");
    if (result.mode === "swap" && result.extensionsPath && path.resolve(result.extensionsPath) !== expected) {
      throw new ActivationFailed("runtime", `The runtime reads its extensions from ${result.extensionsPath}, not ${expected}.`);
    }
    if (result.mode !== "swap") {
      // A part that failed to load refuses the change; the runtime being unreachable for a moment only holds it.
      if (result.loadFailed) throw new ActivationFailed("runtime", `The changed extensions did not load: ${result.reason ?? "no reason given"}`);
      throw new ActivationFailed("busy", `The runtime could not take the changed extensions yet: ${result.reason ?? "no reason given"}`);
    }
    this.options.log("app-source.extensions-reloaded", {
      to: commit.slice(0, 12),
      written: written ?? "checkout",
      ...(result.asleep ? { asleep: true } : {}),
      ms: Math.round(performance.now() - startedAt),
    });
  }

  /** After a take-back: the running runtime goes back to `commit`'s extensions. */
  private async restoreLiveExtensions(cwd: string, commit: string, dir: { root: string; write: boolean }, paths: string[]) {
    try {
      await this.reloadLiveExtensions(cwd, commit, dir, paths);
    } catch (error) {
      this.options.log("app-source.extensions-restore-failed", { to: commit.slice(0, 12), message: errorMessage(error) });
    }
  }

  private async requireIdleWorker() {
    try {
      await requireIdleRuntime(this.options.live);
    } catch (error) {
      throw new PlainFailure("in-progress", errorMessage(error));
    }
  }

  // A synced change or personal draft can be ready without any boot bundles. A busy
  // retained window is an admission delay, not a failed build or a reason to restart.
  private async classifyForApply(cwd: string, from: string, to: string, knownPaths?: string[]) {
    const paths = knownPaths ?? (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", from, to])).split("\0").filter(Boolean);
    const cls = await classifyChangeSet(cwd, from, to, paths, undefined, { canonical: true });
    const handoff = this.options.handoff;
    const retain = handoff?.allows(to, cls) ?? false;
    if (retain && handoff) {
      try {
        await handoff.preflight();
      } catch (error) {
        throw new PlainFailure("in-progress", errorMessage(error));
      }
    }
    return { paths, cls, retain };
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
      requireProof?: boolean;
      wanted?: Wanted;
      undo?: UndoSettle;
      label?: string;
      paths?: string[];
      automatic?: Wanted;
      applied?: AppliedFacts;
    },
  ) {
    const { paths, cls, retain } = await this.classifyForApply(cwd, from, to, meta?.paths);
    this.mark("diff");
    const slotsMove: SlotsMove | null = this.plainUpdater?.installRoot
      ? meta?.kind === "revert"
        ? "undo"
        : meta?.applied?.source === "draft"
          ? "draft"
          : meta?.applied?.source === "upstream"
            ? "update"
            : "fork"
      : null;
    const leavesFolder =
      Boolean(this.plainUpdater?.runsFromSlot) || (slotsMove === "undo" && (await this.plainUpdater?.slotsMode()) === "custom");
    const restart = cls.mode === "restart";
    const undoSlot = (!restart || retain) && slotsMove === "undo" ? await this.plainUpdater?.undoSlot(to) ?? null : null;
    const workerTrees = `${this.options.updateScratchDir}-workers`;
    // Only the runtime's extensions change (tools, skills, agent definitions, prompts): the running runtime loads them
    // again in place, so nothing is replaced and nothing running stops. Otherwise a new worker takes over.
    const extensionsInPlace =
      cls.mode === "runtime" && !cls.runtimeItself && !undoSlot ? this.liveExtensionsDir(cwd, workerTrees) : null;
    const liveWorker = cls.mode === "runtime" && !extensionsInPlace;
    if (liveWorker || retain) await this.requireIdleWorker();
    const install = cls.hasDeps;
    // Whether the runtime worker runs new code after this update. It stays attached across the relaunch either way: the
    // next host sees its build stamp differ from the checkout's and restarts it at once (~30 ms), where quitting it from
    // the old app first held the relaunch on a 4 s work-interrupt timeout. An engine-only pin change is safe too.
    const runtimeRestarts = install || restartsRuntime(paths);
    const keepRuntime = !paths.includes(LAUNCHER_MANIFEST) || (restart && !leavesFolder && await Promise.all([
      git(cwd, ["show", `${from}:${LAUNCHER_MANIFEST}`]),
      git(cwd, ["show", `${to}:${LAUNCHER_MANIFEST}`]),
    ]).then(([before, after]) => sameWorkerLauncher(before, after)).catch(() => false));

    const preparedMatches = Boolean(
      prepared &&
        prepared.to === to &&
        prepared.head === from &&
        prepared.tree === (await git(cwd, ["rev-parse", `${to}^{tree}`]).catch(() => null)),
    );
    const proof = prepared?.verifiedMerge;
    const parents = proof && preparedMatches ? await this.verifiedForkParents(from, to).catch(() => null) : null;
    if (proof && (!parents || parents.release !== proof.release || parents.upstream !== proof.upstream)) prepared = null;
    const signed = prepared?.verifiedChange;
    const verify = this.options.verifyAppChange;
    if (signed && (!preparedMatches || !verify || !prepared?.tree ||
      !await verifyChange(cwd, to, prepared.tree, verify, undefined, signed).catch(() => null))) {
      // An explicit local click may start an ordinary fresh build, never adopt revoked bundles.
      prepared = null;
    }
    if (meta?.requireProof && !prepared) throw new PlainFailure("nothing", "This change needs Update on this computer.");
    const checked = Boolean(preparedMatches && prepared?.bundles);
    let bootBundles = preparedMatches ? prepared?.bootBundles : undefined;
    // A change to what the runtime worker runs goes in only once its runtime has started (checkRuntimeStarts): a host
    // bundle that builds says nothing about the agent harness the runtime assembles at start. A published release is
    // the one exception: it is the tree the release itself checked.
    let runtimeOwed =
      !liveWorker && touchesRuntimeSource(paths) &&
      !(preparedMatches && prepared?.runtimeChecked) &&
      !(await isAncestor(cwd, to, UPSTREAM_REF).catch(() => false));
    const runtimeCheck = () => (runtimeOwed ? { checkRuntime: { log: this.options.log } } : {});
    const refuseUnstarted = (output: string): never => {
      this.options.log("app-source.apply-build-failed", { to: to.slice(0, 12), output });
      throw new RuntimeWouldNotStart(output);
    };
    const keepsBootBundles = !hostRunsInEngine();
    if (restart && (!checked || (keepsBootBundles && !bootBundles))) {
      // The bun the next version runs on builds its boot bundles: bundles from another bun are not adopted.
      const nextBun = keepsBootBundles ? await nextVersionBun(cwd, to, null, this.options.log) : null;
      const built = await buildOnScratch({
        cwd,
        commit: to,
        scratch: `${this.options.updateScratchDir}-apply`,
        ...(preparedMatches && prepared?.stagedTree
          ? { stagedTree: { dir: path.join(prepared.dir, "g"), skipped: prepared.stagedTree.skipped, log: this.options.log } }
          : {}),
        // Built against the version's own packages, so its boot bundles hold what the restart installs.
        installPackages: install,
        ...runtimeCheck(),
        ...(nextBun
          ? {
              keepBootBundles: {
                into: `${this.options.updateScratchDir}-boot-bundles`,
                env: launchEnv(),
                log: this.options.log,
                ...(nextBun === bunExecutable() ? {} : { bun: nextBun }),
              },
            }
          : {}),
      });
      this.mark("build");
      if (built.ok) {
        if (built.bootBundles) bootBundles = built.bootBundles;
        if (built.runtimeChecked) runtimeOwed = false;
      } else if (checked) {
        // The version passed its check when it was prepared; only the boot bundles are missing, and it still starts
        // (from source) without them.
        this.options.log("app-source.boot-bundles-build-failed", { to: to.slice(0, 12), output: built.output.slice(-2_000) });
      } else {
        refuseUnstarted(built.output);
      }
    }
    if (runtimeOwed) {
      const started = await buildOnScratch({
        cwd,
        commit: to,
        scratch: `${this.options.updateScratchDir}-apply`,
        skipHostBuild: true,
        installPackagesIfLinkedFails: install,
        ...runtimeCheck(),
      });
      this.mark("runtime-check");
      if (!started.ok) refuseUnstarted(started.output);
    }

    const workerTree = liveWorker && !undoSlot ? await prepareWorkerTree(cwd, to, workerTrees, this.options.log) : null;
    if (workerTree && !workerTree.ok) throw new RuntimeWouldNotStart(workerTree.output);
    const runtimeDir = workerTree?.root ?? (liveWorker ? undoSlot : null);
    if (runtimeDir) this.mark("worker-ready");
    let covering: Promise<CoveredWindow | null> | null = null;
    let phase: ApplyPhase = "planned";
    let installedDeps = false;
    let holding: Promise<RelaunchHold | null> | null = null;
    if (!recheck && restart) {
      const quiet = await this.waitForHostQuiet();
      if (quiet.waited) this.mark("host-quiet");
      if (quiet.stillBusyReason) {
        this.options.log("app-source.restart-deferred-activity", {
          to: to.slice(0, 12),
          reason: quiet.stillBusyReason,
        });
        throw new PlainFailure(
          "in-progress",
          `${quiet.stillBusyReason} The update will be retried once it finishes.`,
        );
      }
    }
    // A runtime that keeps its code goes on answering across the restart; one that restarts waits for the reply.
    if (restart && !retain && runtimeRestarts && (await this.waitForReply())) this.mark("reply");
    try {
      const passed = recheck ? await this.momentPassed(recheck, disturbs(cls, Boolean(retain))) : null;
      if (passed) {
        this.options.log("app-source.moment-passed", { to: to.slice(0, 12), recheck, why: passed });
        throw new PlainFailure("in-progress", "Stella came back into use before this could go in. It goes in at the next quiet moment.");
      }
      if (!recheck && restart) {
        const busyNow = await this.activeHostActivityReason();
        if (busyNow) {
          this.options.log("app-source.restart-deferred-activity", { to: to.slice(0, 12), reason: busyNow });
          throw new PlainFailure("in-progress", `${busyNow} The update will be retried once it finishes.`);
        }
      }
      if (!this.automaticAllowed(meta?.automatic)) {
        this.options.log("app-source.auto-update-stopped", { to: to.slice(0, 12), at: "move" });
        throw new AutomaticOff();
      }
      if (retain) {
        await this.checkHandoff(recheck ? disturbs(cls, true) : null);
        // A dialog may have opened during the build. Leave HEAD alone in that case.
        await this.options.handoff?.preflight();
      }
      if (liveWorker) await this.requireIdleWorker();
      if (!restart && cls.hasUi) covering = this.options.coverRenderer?.() ?? null;
      if (checked && proof && parents) {
        // A fork can arrive before the matching upstream ref. Preserve the signed release's
        // downgrade floor even when the ordinary Git gate still sees only its predecessor.
        const [current, tree] = await Promise.all([
          this.verifiedForkParents(from, to).catch(() => null),
          git(cwd, ["--no-replace-objects", "rev-parse", `${to}^{tree}`]).catch(() => null),
        ]);
        if (!current || current.release !== proof.release || current.upstream !== proof.upstream || tree !== prepared?.tree) {
          throw new PlainFailure("in-progress", "The update changed. Stella will check it again.");
        }
        await this.recordRelease(cwd, to, { ok: true, raise: current.raise });
      }
      if (prepared?.verifiedChange && verify && !await verify(prepared.verifiedChange.digest, prepared.verifiedChange.proof).catch(() => false)) {
        if (meta?.requireProof) throw new PlainFailure("nothing", "This change needs Update on this computer.");
        throw new PlainFailure("in-progress", "Device pairing changed. Press Update to build here.");
      }
      if (meta?.applied?.source === "draft" && this.options.signAppChange) {
        await markAuthored(cwd, to).catch(() => undefined);
      }
      hostSwapHooks.uiBridge?.setWatcherPaused?.(true);
      await this.moveHead(cwd, from, to, receipt, paths, () => this.automaticAllowed(meta?.automatic), !restart);
      phase = "moved";
      this.mark("sign");
      const settled = async () => {
        const written = await this.settleReceipt(cwd, from, to, receipt);
        await (settle?.() ?? Promise.resolve()).catch((error: unknown) =>
          this.options.log("app-source.settle-failed", { message: errorMessage(error) }),
        );
        if (written) await this.endApply(cwd);
      };

      if (restart) {
        // The runtime worker outlives this restart when only its extensions changed (its build stays the same): it
        // takes them in place like any extensions-only update. A failure here leaves it on the ones it had.
        if (keepRuntime && !install && touchesOnlyRuntimeExtensions(paths)) {
          const dir = this.liveExtensionsDir(cwd, workerTrees);
          if (dir) {
            await this.reloadLiveExtensions(cwd, to, dir, paths).catch((error: unknown) =>
              this.options.log("app-source.extensions-reload-failed", { to: to.slice(0, 12), message: errorMessage(error) }),
            );
          }
        }
        if (!retain) holding = this.options.beforeRelaunch?.() ?? Promise.resolve(null);
        if (install) {
          await this.armDeps(cwd, { why: `installing ${to.slice(0, 12)}'s packages`, from, to });
          phase = "installing";
          await this.install(cwd);
          installedDeps = true;
          this.mark("install");
        }
        if (retain && this.options.handoff) {
          // No hold window and no owner change while building. The new process can read its bundles,
          // but cannot open a database, register IPC or touch a window before it owns the bridge.
          const target = undoSlot ?? cwd;
          const successor = undoSlot ? path.basename(undoSlot) : to;
          const restore = await this.plainUpdater?.checkpoint(successor) ?? (async () => null);
          if (!undoSlot) {
            if (bootBundles) await adoptBootBundles(cwd, bootBundles, this.options.log);
            if (runtimeRestarts || leavesFolder) await this.buildRuntimeBytecodeFor(cwd, to);
          }
          this.mark("prebuild");
          await this.options.handoff.replace({
            to,
            target,
            check: async () => {
              if (!this.automaticAllowed(meta?.automatic)) throw new ActivationFailed("busy", "Automatic updates were turned off.");
              await this.checkHandoff(recheck ? disturbs(cls, true) : null);
              if (await git(cwd, ["rev-parse", "HEAD"]) !== to) throw new ActivationFailed("busy", "Stella changed meanwhile.");
            },
            select: async (stageHost) => slotsMove && this.plainUpdater
              ? this.plainUpdater.followLiveCheckout(to, slotsMove, true, undoSlot, stageHost)
              : to,
            restore,
            log: this.options.log,
          });
          // The native commit is irreversible. No catch path below this line may restore the old
          // checkout, cancel the candidate or admit another update, even if receipt writing fails.
          phase = "relaunching";
          this.holdStateForRelaunch();
          try {
            await this.journalPhase(cwd, "kept");
            if (install) await this.dischargeDeps(cwd, "kept");
            await this.recordApplied(cwd, from, to, meta?.applied, "in-place");
            await settled();
            this.options.log("app-source.handoff", { files: paths.length, mode: "retained-host", to: successor.slice(0, 12) });
            this.logTimeline("retained-host");
          } catch (error) {
            this.options.log("app-source.settle-failed", { message: errorMessage(error) });
          } finally {
            this.options.relaunch({ retained: true, keepRuntime });
          }
          return;
        }
        const lockHash =
          install && this.options.launcherPreparesOnRelaunch
            ? createHash("sha256")
                .update(await fs.readFile(path.join(cwd, "bun.lock")))
                .digest("hex")
            : undefined;
        // Stella starts from another folder after this restart (a release slot → the checkout, or back): slots.json must
        // name it first, or the restart would start the old folder without this change. Failing that, the move is taken
        // back (phase moved/installing) and nothing restarts.
        let slotsFollowed = false;
        if (slotsMove && leavesFolder) {
          await this.noteSlotsMoved(to, slotsMove, true);
          slotsFollowed = true;
        }
        phase = "kept";
        await this.journalPhase(cwd, "kept");
        if (install) await this.dischargeDeps(cwd, "kept");
        this.options.log("app-source.applied", {
          files: paths.length,
          mode: "restart",
          reason: cls.mode === "restart" ? cls.reason : "starts from another folder",
          bootBundles: Boolean(bootBundles),
          runtimeRestarts,
          keepRuntime,
        });
        await this.recordApplied(cwd, from, to, meta?.applied, "relaunch");
        const settling = settled();
        const adopting = bootBundles ? adoptBootBundles(cwd, bootBundles, this.options.log) : null;
        // The checkout's optional bytecode cache is stamped after files move. Don't hold a full
        // restart on a second compile: the worker starts from source and warms it after startup.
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
        if (slotsMove && !slotsFollowed) await this.noteSlotsMoved(to, slotsMove);
        await (await holding)?.commit().catch((error: unknown) =>
          this.options.log("app-source.hold-commit-failed", { message: errorMessage(error) }),
        );
        this.mark("hold");
        phase = "relaunching";
        this.logTimeline("relaunch");
        this.holdStateForRelaunch();
        this.options.relaunch({ keepRuntime });
        return;
      }

      const covered = await covering;
      const oldUi = this.plainUpdater?.activeUiSlot;
      const previousDir = oldUi ?? cwd;
      const uiDir = undoSlot ?? cwd;
      const render = async () => {
        const apply = async () => (await (undoSlot
          ? this.options.applyRelease?.(undoSlot)
          : this.options.applyRendererChanges(paths, cwd))) ?? { mode: "none" as const };
        return covered ? covered.reveal(apply) : apply();
      };
      const restoreSlot = slotsMove && this.plainUpdater ? await this.plainUpdater.checkpoint(undoSlot ? path.basename(undoSlot) : to) : null;
      let selecting = false;
      let extensionsSynced = false;
      let activeCommit = to;
      phase = "swapping";
      const outcome = await activateLive({
        live: this.options.live,
        sourceDir: cwd,
        ...(runtimeDir ? { runtimeDir } : {}),
        ...(recheck ? { checkRuntimeQuiet: () => this.checkRuntimeQuiet() } : {}),
        ...(cls.hasUi ? { render } : {}),
        commit: async () => {
          if (extensionsInPlace) {
            extensionsSynced = true;
            await this.reloadLiveExtensions(cwd, to, extensionsInPlace, paths);
          }
          await this.journalPhase(cwd, "kept");
          if (slotsMove && this.plainUpdater) {
            selecting = true;
            activeCommit = await this.plainUpdater.followLiveCheckout(to, slotsMove, cls.hasUi, undoSlot);
            await this.options.reportLive(activeCommit);
            this.plainVerdict = null;
          }
        },
        rollback: async (rendered, cause) => {
          phase = "taking-back";
          const why = errorMessage(cause);
          if (cause instanceof ActivationFailed && cause.stage === "renderer") await this.refuseMove(cwd, from, to, why);
          await this.logRestore("restore", cwd, from, to, why);
          const taken = await this.takeBackMove(cwd, from, to, why, false);
          if (!taken.ok) throw new TakeBackIncomplete(from, to, taken.reason);
          if (extensionsInPlace && extensionsSynced) await this.restoreLiveExtensions(cwd, from, extensionsInPlace, paths);
          await this.options.afterApply?.(cwd);
          const restoredCommit = selecting && restoreSlot ? await restoreSlot() : null;
          if (rendered) {
            const restored = await (oldUi ? this.options.applyRelease?.(oldUi) : this.options.applyRendererChanges(paths, previousDir));
            if (!restored || restored.mode === "failed" || restored.mode === "reload") {
              throw new TakeBackIncomplete(from, to, "The previous interface could not be restored.");
            }
          }
          if (restoredCommit) await this.options.reportLive(restoredCommit);
          this.plainVerdict = null;
          phase = "taken-back";
          this.options.log("app-source.live-taken-back", { to: to.slice(0, 12), why, rendered });
        },
      });
      phase = "kept";
      this.mark("active");
      if (paths.some((file) => file.startsWith(LOCALE_CATALOG_PREFIX))) reloadMainCatalogs(uiDir);
      this.options.log("app-source.applied", {
        files: paths.length,
        mode: cls.mode,
        ...(extensionsInPlace ? { extensions: "in-place" } : {}),
        ...outcome,
        active: activeCommit.slice(0, 12),
      });
      await this.recordApplied(cwd, from, to, meta?.applied, liveWorker ? "runtime" : "in-place");
      if (liveWorker) {
        await this.markRuntimeStarted(cwd, to, from, "live worker accepted").catch((error: unknown) =>
          this.options.log("app-source.runtime-proof-failed", { message: errorMessage(error) }),
        );
      } else if (!this.plainUpdater?.runsFromSlot) {
        this.queue = this.queue.then(() => this.proveRunningVersion(cwd, "in-place update"));
      }
      await settled();
    } catch (error) {
      this.options.log("app-source.apply-stopped", { phase, message: errorMessage(error) });
      if (phase === "moved" || phase === "installing") {
        await this.rollBack(cwd, from, to, phase, installedDeps);
      }
      if (phase !== "relaunching") {
        await (await holding)?.release();
        await (await covering)?.cancel();
      }
      if (error instanceof ActivationFailed) {
        if (error.stage === "renderer") throw new RendererRejected("stoppedShowing", error.message);
        if (error.stage === "busy") throw new PlainFailure("in-progress", error.message);
        throw new RuntimeWouldNotStart(error.message);
      }
      throw error;
    } finally {
      if (phase !== "relaunching") hostSwapHooks.uiBridge?.setWatcherPaused?.(false);
      if (liveWorker) {
        const keep = this.options.live.activeRuntimeDir();
        if (keep) await pruneWorkerTrees(workerTrees, keep).catch((error: unknown) => this.options.log("app-source.worker-prune-failed", { message: errorMessage(error) }));
      }
    }
  }

  /**
   * slots.json follows a move of the checkout (#105). A failure is logged and leaves the move as it is, unless `must`
   * (Stella is about to start from the folder slots.json names): then it throws, so the move is taken back.
   */
  private async noteSlotsMoved(to: string, move: SlotsMove, must = false) {
    try {
      const noted = await this.plainUpdater?.noteCheckoutMoved(to, move);
      this.plainVerdict = null;
      if (noted) this.options.log("app-source.slots-followed", { to: to.slice(0, 12), move, mode: noted.mode, restart: noted.restart });
    } catch (error) {
      this.options.log("app-source.slots-follow-failed", { to: to.slice(0, 12), move, must, message: errorMessage(error) });
      if (must) throw new Error(`Stella couldn't record which version to start (${errorMessage(error)}), so the change wasn't put in.`);
    }
  }

  /** Builds the runtime worker's bytecode for the checkout now at `to`, with the bun its next start runs on. */
  private async buildRuntimeBytecodeFor(cwd: string, to: string): Promise<boolean> {
    const bun = await nextVersionBun(cwd, to, null, this.options.log).catch(() => null);
    if (!bun) return false;
    return buildRuntimeBytecode(cwd, bun, this.options.log);
  }
  private async recordApplied(cwd: string, from: string, to: string, facts: AppliedFacts | undefined, took: StellaUpdateTook) {
    const record = await this.describeApplied(cwd, from, to, facts, took);
    if (record) await this.writeApplied(record);
    if (record?.kind === "draft" && facts?.draft) this.noteDraftOutcome({ event: "draftApplied", draft: facts.draft, sha: to });
    if (record?.kind === "undo" && facts?.undone) {
      this.noteDraftOutcome({ event: "draftUndone", sha: facts.undone });
    }
  }

  private noteDraftOutcome(note: AlwaysOnOutcomeNote) {
    const baseUrl = this.backendUrl();
    if (!baseUrl || !this.options.hasConnectedAccount()) return;
    const client = this.backendClient(baseUrl);
    void client
      .read("alwaysOn.status", {}, { timeoutMs: 10_000 })
      .then(async (status) => {
        if (alwaysOnIsActive(status)) await client.call("alwaysOn.noteOutcome", note);
      })
      .catch((error) => this.options.log("app-source.outcome-note-failed", { event: note.event, message: errorMessage(error) }));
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
        const release = updateVersion ? await this.releaseNumber(cwd, updateVersion) : undefined;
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

  private async releaseNumber(cwd: string, version: string) {
    const trailer = (
      await gitRaw(cwd, ["log", "-1", "--format=%(trailers:key=Stella-Release,valueonly,separator=%x2C)", version, "--"])
    ).stdout.trim();
    const release = Number.parseInt(trailer, 10);
    return Number.isSafeInteger(release) && release > 0 ? release : undefined;
  }

  private async showWentBack() {
    try {
      const last = this.options.stellaDataDir ? lastWentBack(this.options.stellaDataDir) : null;
      if (last?.wentBackFrom) {
        const under = last.withoutOwnChanges || last.release ? last.to : ((await this.plainUpdater?.releaseUnder(last.to)) ?? last.to);
        this.wentBack = {
          left: last.wentBackFrom,
          date: last.at,
          release: String(last.release ?? under.slice(0, 7)),
          ownChanges: !last.withoutOwnChanges,
        };
      }
    } catch (error) {
      this.options.log("app-source.update-record-failed", { at: "went-back", message: errorMessage(error) });
    }
    this.wentBackUnknown = false;
    void this.refresh();
  }

  /** The launcher started a clean release because the person's own version didn't: Stella knows, and can bring it back. */
  private async noteLeftOwnVersion() {
    const dataDir = this.options.stellaDataDir;
    if (!dataDir) return;
    try {
      const fallback = await this.plainUpdater?.leftOwnVersion();
      if (!fallback) return;
      const cwd = this.options.stellaAppDir;
      await noteRunningHead(dataDir, fallback.running, fallback.left, "without", await this.releaseNumber(cwd, fallback.running));
    } catch (error) {
      this.options.log("app-source.update-record-failed", { at: "fallback", message: errorMessage(error) });
    }
  }

  private async noteRunning(cwd: string) {
    const dataDir = this.options.stellaDataDir;
    if (!dataDir) return;
    try {
      const [head, wentBackFrom] = await Promise.all([
        git(cwd, ["rev-parse", "HEAD"]),
        gitRaw(cwd, ["rev-parse", "--verify", "--quiet", "refs/stella/returned-from^{commit}"]).then((result) => result.stdout.trim() || null),
      ]);
      this.launchedHead = head;
      const own = Boolean(wentBackFrom) && (await this.plainUpdater?.slotsMode()) === "custom";
      const under = own ? await this.plainUpdater?.releaseUnder(head) : null;
      await noteRunningHead(dataDir, head, wentBackFrom, own ? "with" : undefined, under ? await this.releaseNumber(cwd, under) : undefined);
    } catch (error) {
      this.options.log("app-source.update-record-failed", { at: "start", message: errorMessage(error) });
    }
  }

  /**
   * Whether the version checked out now has a runtime that starts, proven once per version: `refs/stella/runtime-started`
   * names the last version whose runtime came up. A move to anything else (an Update, a draft, the launcher, another
   * computer's change, a hand-made reset) that changed what the runtime runs is checked with the version's own start
   * check against this checkout; one whose runtime can't start is taken back to the last version that did.
   */
  private async proveRunningVersion(cwd: string, why: string) {
    if (this.disposed || !this.options.installed || this.linkedCheckout) return;
    try {
      const head = await git(cwd, ["rev-parse", "HEAD"]);
      const proven =
        (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${RUNTIME_STARTED_REF}^{commit}`])).stdout.trim() || null;
      if (proven === head) return;
      const changed = proven
        ? (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", proven, head])).split("\0").filter(Boolean)
        : null;
      if (changed && !touchesRuntimeSource(changed)) {
        await this.markRuntimeStarted(cwd, head, proven, "no runtime change");
        return;
      }
      const check = (again: boolean) =>
        checkRuntimeStarts(cwd, this.options.log, {
          work: `${this.options.updateScratchDir}-start-check`,
          aot: false,
          background: true,
          why: again ? `${why}, again` : why,
        });
      let started = await check(false);
      // Going back undoes a version: only on a failure the version's code gives twice, never on a passing hiccup.
      if (!started.ok && started.definite && proven && !this.disposed) {
        const again = await check(true);
        if (again.ok || again.step !== started.step) started = again.ok ? again : { ...again, definite: false };
      }
      if (this.disposed || (await git(cwd, ["rev-parse", "HEAD"])) !== head) return;
      if (started.ok) {
        await this.markRuntimeStarted(cwd, head, proven, "started");
        return;
      }
      if (!started.definite || !proven) {
        this.options.log("app-source.runtime-unproven", {
          head: head.slice(0, 12),
          proven: proven?.slice(0, 12) ?? null,
          why: proven ? "the check couldn't run" : "no version has been proven yet",
        });
        return;
      }
      await this.takeBackUnstartedRuntime(cwd, proven, head, changed ?? [], started.output);
    } catch (error) {
      this.options.log("app-source.runtime-prove-failed", { why, message: errorMessage(error) });
    }
  }

  private async markRuntimeStarted(cwd: string, head: string, proven: string | null, how: string) {
    await git(cwd, ["update-ref", "-m", `stella: runtime started (${how})`, RUNTIME_STARTED_REF, head]);
    this.options.log("app-source.runtime-proven", { head: head.slice(0, 12), after: proven?.slice(0, 12) ?? null, how });
  }

  /** `head`'s runtime doesn't start: the checkout goes back to `proven` (its packages too when they differ), the move is
   * remembered as one Stella went back from so nothing takes it again by itself, a draft is refused and its task told,
   * and Stella starts again on `proven`. */
  private async takeBackUnstartedRuntime(cwd: string, proven: string, head: string, changed: string[], output: string) {
    const why = `its runtime didn't start: ${output.split("\n").slice(1).find((line) => line.trim())?.trim() ?? output}`.slice(0, 600);
    this.options.log("app-source.runtime-start-failed", { head: head.slice(0, 12), proven: proven.slice(0, 12), output: output.slice(0, 2_000) });
    await this.logRestore("restore", cwd, proven, head, why);
    const taken = await this.takeBackMove(cwd, proven, head, why, installs(changed)).catch(
      (error: unknown) => ({ ok: false, stage: "git", reason: errorMessage(error) }) as const,
    );
    if (!taken.ok) {
      this.options.log("app-source.runtime-take-back-failed", { head: head.slice(0, 12), proven: proven.slice(0, 12), stage: taken.stage, message: taken.reason });
      return;
    }
    await gitRaw(cwd, ["update-ref", "-m", "stella: runtime didn't start", RETURNED_FROM_REF, head]);
    const knownGood = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${KNOWN_GOOD_REF}^{commit}`])).stdout.trim();
    if (knownGood === head) await gitRaw(cwd, ["update-ref", "-m", "stella: runtime didn't start", KNOWN_GOOD_REF, proven]);
    await this.refuseTakenBackAuto(cwd, { from: proven, to: head }).catch((error: unknown) =>
      this.options.log("app-source.rollback-auto-failed", { message: errorMessage(error) }),
    );
    const drafts = (await gitRaw(cwd, ["for-each-ref", "--format=%(refname:strip=2)", "--points-at", head, "refs/heads/draft/"])).stdout
      .split("\n")
      .map((line) => line.trim().slice("draft/".length))
      .filter(Boolean);
    for (const draft of drafts) {
      await this.rememberRejection(cwd, head, "runtimeStopped").catch(() => undefined);
      await this.tellItsTask(cwd, draft, head, output, { note: unstartedDraftNote(draft, output, true), stellaDrafts: true }).catch((error: unknown) =>
        this.options.log("app-source.rollback-notify-failed", { message: errorMessage(error) }),
      );
    }
    await Promise.resolve(this.options.afterApply?.(cwd)).catch((error: unknown) =>
      this.options.log("app-source.rollback-sign-failed", { message: errorMessage(error) }),
    );
    this.options.log("app-source.runtime-taken-back", {
      from: head.slice(0, 12),
      to: proven.slice(0, 12),
      reinstalled: taken.reinstalled ? taken.reinstalled.ok : undefined,
      drafts: drafts.length,
    });
    this.holdStateForRelaunch();
    this.options.relaunch();
  }
  private async refuseTakenBackAuto(cwd: string, spec: { from: string; to: string; wanted?: unknown } | null) {
    if (!spec) return;
    const named = spec.wanted as Partial<Wanted> | undefined;
    const versions = new Set<string>();
    if (named?.kind === "version" && named.auto && typeof named.version === "string") versions.add(named.version);
    const intent = await this.loadIntent();
    for (const entry of intent.wanted) {
      if (entry.kind !== "version" || !entry.auto || versions.has(entry.version)) continue;
      if (await isAncestor(cwd, entry.version, spec.to)) versions.add(entry.version);
    }
    for (const version of [intent.autoTaking, intent.autoCutShort?.version]) {
      if (!version || versions.has(version) || !(await isAncestor(cwd, version, spec.to))) continue;
      if (!(await isAncestor(cwd, version, spec.from))) versions.add(version);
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

  private async rollBack(
    cwd: string,
    from: string,
    to: string,
    phase: "moved" | "installing",
    installedDeps = false,
  ) {
    const deps = phase === "installing" || installedDeps;
    const why = `apply stopped while ${phase}`;
    await this.logRestore("restore", cwd, from, to, why);
    const taken = await this.takeBackMove(cwd, from, to, why, deps).catch(
      (error: unknown) => ({ ok: false, stage: "git", reason: errorMessage(error) }) as const,
    );
    const left = taken.ok || taken.stage !== "git" ? null : taken.reason;
    const reinstalled = deps && !left ? taken.ok : undefined;
    this.options.log("app-source.apply-rolled-back", {
      to: to.slice(0, 12),
      phase,
      restored: !left,
      ...(left ? { message: left } : {}),
      ...(reinstalled === undefined ? {} : { reinstalled }),
    });
  }

  private async restoreCheckout(cwd: string, from: string, to: string, why: string, dirty: Set<string>): Promise<string | null> {
    await this.logRestore("restore", cwd, from, to, why);
    const { left, kept } = await checkoutMove.restoreCheckout(this.gitIn(cwd), from, to, dirty);
    if (kept.length > 0) this.options.log("app-source.move-kept-edits", { files: kept.slice(0, 10), count: kept.length });
    return left;
  }

  private gitIn(cwd: string): CheckoutGit {
    return (args, options) => gitRaw(cwd, args, options);
  }

  private async takeBackMove(cwd: string, from: string, to: string, why: string, install: boolean) {
    try {
      return await checkoutMove.takeBackMove({
        git: this.gitIn(cwd),
        from,
        to,
        why,
        ...(install ? { install: () => this.install(cwd) } : {}),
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

  private async tellItsTask(
    cwd: string,
    name: string,
    tip: string,
    detail: string,
    options: { note?: string; stellaDrafts?: boolean } = {},
  ) {
    if ((isStellaDraft(name) && !options.stellaDrafts) || this.toldTasks.has(tip)) return;
    this.toldTasks.add(tip);
    const file = path.join(await this.commonDir(cwd), REJECTED_DIR, tip);
    const kept = await fs.readFile(file, "utf8").catch(() => null);
    if (kept?.includes("\ntold")) return;
    if (kept !== null) await fs.appendFile(file, "told\n").catch(() => undefined);
    const agentId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, name);
    const told = agentId
      ? await this.options
          .tellAgent?.(agentId, `draft-rejected:${tip}`, options.note ?? rejectedDraftNote(name, detail))
          .catch(() => false)
      : false;
    this.options.log("app-source.rejection-sent", { draft: name, told: told === true });
  }

  private autoCandidates(): AutoCandidate[] {
    const candidates = this.pruneWaits();
    const state = this.state;
    return state.busy || state.merging ? [] : candidates;
  }

  /**
   * One that went in, was skipped or was replaced by a newer one waits for nothing any more. Pruned whenever the state
   * is read again, busy or not and whatever the auto-taker is doing, so Update never shows for a wait with nothing behind it.
   */
  private pruneWaits(): AutoCandidate[] {
    const state = this.state;
    const candidates = [...this.draftCandidates(state), this.wantedCandidate(state), this.versionCandidate(), this.accountCandidate()].filter(
      (candidate): candidate is AutoCandidate => candidate !== null,
    );
    const stale = [...this.waits].filter(([, wait]) => !candidates.some((candidate) => candidate.key === wait.key));
    if (stale.length > 0) {
      for (const [what] of stale) this.waits.delete(what);
      this.options.log("app-source.update-waits-pruned", { what: stale.map(([what]) => what.slice(0, 32)).join(",") });
      this.publish(this.state);
    }
    return candidates;
  }

  private async autoMoment(key: string, impact: Disturbs | null, what: string): Promise<Moment | null> {
    if (impact === null) {
      if (!this.busy && (await this.chatQuiet()) === null) return "quiet";
      this.auto.wait(key, AUTO_APPLY_RETRY_MS);
      return null;
    }
    return this.quietMoment(key, impact, what);
  }

  private draftCandidates(state: AppSourceState): AutoCandidate[] {
    if (!this.autoUpdateOn()) return [];
    const offered = (entry: AppSourceWaiting): entry is AppSourceDraftOffer =>
      entry.kind === "draft" &&
      !entry.adding &&
      !entry.problem &&
      !entry.userApplies &&
      !entry.includedIn;
    return state.waiting
      .filter((entry): entry is AppSourceDraftOffer => offered(entry) && !this.auto.isDone(this.draftAutoKey(entry)))
      .map((offer) => this.draftCandidate(offer, offered));
  }

  private draftCandidate(
    offer: AppSourceDraftOffer,
    offered: (entry: AppSourceWaiting) => entry is AppSourceDraftOffer,
  ): AutoCandidate {
    const key = this.draftAutoKey(offer);
    return {
      key,
      run: async () => {
        if (!this.state.waiting.some((entry) => offered(entry) && entry.sha === offer.sha) || this.state.merging) return;
        if (!this.autoUpdateOn()) return;
        if (offer.agentId && await this.draftTaskRunning(offer.agentId)) {
          this.waitForMoment(key, key, "nothing", { moment: null, waitingOn: "task", detail: "The task making this change is still active or being checked." });
          return;
        }
        const impact = await this.draftDisrupts(offer.sha).catch(() => null);
        if (impact === null) {
          this.auto.wait(key, AUTO_UPDATE_POLL_MS);
          return;
        }
        const restart = impact === "restart";
        const moment = await this.autoMoment(key, impact, key);
        if (!moment || !this.autoUpdateOn()) return;
        this.options.log("app-source.auto-update", { what: key.slice(0, 18), draft: offer.name, restart, moment });
        const name = offer.name;
        const result = await this.exclusive((cwd) =>
          this.takeDraft(
            cwd,
            name,
            isUpdateDraft(name) ? (to) => this.noteVersionIn(cwd, to) : undefined,
            offer.sha,
            "moment",
          ),
        );
        if (result.ok || result.reason !== "in-progress") this.options.log("app-source.auto-applied", {
          draft: offer.name,
          ok: result.ok,
          ...(result.ok ? {} : { error: result.error }),
        });
        if (!result.ok && RETRYABLE.has(result.reason ?? "unexpected")) {
          const { failures, inMs } = this.retryUpdate(key, result);
          if (failures) this.options.log("app-source.auto-apply-retry", { draft: offer.name, failures, inMs });
          // From here on it waits for the user too, so it is offered as theirs to put in.
          if (failures === AUTO_SHOWN_AFTER_FAILURES) void this.refresh();
        } else {
          this.auto.finish(key);
          if (!result.ok) void this.refresh();
        }
      },
    };
  }

  /**
   * Before HEAD moves to `to` (an Undo, an older draft, any move): the data on disk must be what `to` reads, since it
   * opens it the moment it runs. What can be stepped back losslessly is (pi.live relabelled to the version `to` reads,
   * memory given the rules.md layout-1 versions read; storage-formats/step-back.ts); anything else refuses the move.
   * A runtime still open on a store steps it back again as it closes (format-guard.ts stepBackOnClose).
   */
  private async stepDataBackFor(cwd: string, to: string) {
    const dataDir = this.options.stellaDataDir;
    if (!dataDir || !this.options.installed) return;
    const { reader, source } = await readerOf(cwd, to);
    return prepareStepBack(dataDir, reader, async (plan) => {
      if (plan.refused.length > 0) {
        this.options.log("app-source.data-step-back-refused", { to: to.slice(0, 12), source, unreadable: plan.refused.slice(0, 8) });
        throw new PlainFailure(
          "data-newer",
          "Your chats are stored in a newer format than that version of Stella reads, so it wasn't applied.",
        );
      }
      if (!needsStepBack(plan)) return;
      const done = await applyStepBack(dataDir, plan);
      this.options.log("app-source.data-stepped-back", { to: to.slice(0, 12), source, steps: describeStepBack(plan), ...done });
    });
  }

  private async moveHead(
    cwd: string,
    from: string,
    to: string,
    receipt?: Receipt,
    changedPaths?: string[],
    stillWanted?: () => boolean,
    checkedInPlace = false,
  ) {
    this.refuseInCheckout();
    await this.recordRelease(cwd, to, await this.assertReleaseGate(cwd, from, to, "apply"));
    await this.setStraysAside(cwd);
    const dirty = await checkoutMove.dirtyPaths(this.gitIn(cwd), from, to, changedPaths);
    using _packing = await this.stepDataBackFor(cwd, to);
    await this.options.beforeMove?.(cwd, to);
    await this.beginApply(cwd, {
      from,
      to,
      phase: "moving",
      dirty: [...dirty],
      at: Date.now(),
      ...(receipt ? { receipt } : {}),
    });
    if (checkedInPlace) await this.writePendingChecks(cwd, { from, to, dirty: [...dirty], at: Date.now() });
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
      unreadable(error);
      throw new PlainFailure("in-progress", `The last change's record couldn't be read: ${errorMessage(error)}`);
    }
    return this.applyJournal;
  }

  private async writeApplyJournal(cwd: string, journal: ApplyJournal | null) {
    const commonDir = await this.commonDir(cwd);
    this.applyGen += 1;
    this.applyJournal = journal;
    await checkoutMove.writeApplyJournal(commonDir, journal);
  }

  private async beginApply(cwd: string, journal: ApplyJournal) {
    await this.writeApplyJournal(cwd, journal);
  }

  private async refuseMove(cwd: string, from: string, to: string, why: string) {
    this.applyGen += 1;
    this.applyJournal = undefined;
    await checkoutMove.refuseMove(await this.commonDir(cwd), from, to, why);
  }

  private async forgetRefusal(cwd: string) {
    await checkoutMove.clearMoveRefusal(await this.commonDir(cwd)).catch((error: unknown) =>
      this.options.log("app-source.refusal-clear-failed", { message: errorMessage(error) }),
    );
  }

  private async movesRefused(cwd: string, from: string, to: string) {
    const refusal = await checkoutMove.readMoveRefusal(await this.commonDir(cwd)).catch(() => null);
    return refusal?.from === from && refusal.to === to;
  }

  private async settleRefusal(cwd: string) {
    const commonDir = await this.commonDir(cwd);
    const refusal = await checkoutMove.readMoveRefusal(commonDir);
    if (!refusal || (await git(cwd, ["rev-parse", "HEAD"])) === refusal.to) return;
    const receipt = validReceipt(refusal.receipt);
    this.options.log("app-source.refusal-settled", { from: refusal.from.slice(0, 12), to: refusal.to.slice(0, 12) });
    await this.refuseTakenBackAuto(cwd, { from: refusal.from, to: refusal.to });
    if (receipt?.draftTip) {
      await this.rememberRejection(cwd, receipt.draftTip, "stoppedRunning");
      if (receipt.draft) await this.tellItsTask(cwd, receipt.draft, receipt.draftTip, refusal.why);
    }
    await checkoutMove.clearMoveRefusal(commonDir);
  }

  private async journalPhase(cwd: string, phase: ApplyJournal["phase"]) {
    const journal = await this.readApplyJournal(cwd);
    if (journal && journal.phase !== phase) await this.writeApplyJournal(cwd, { ...journal, phase });
    if (phase === "kept") await this.writePendingChecks(cwd, null);
  }

  private async pendingChecksFile(cwd: string) {
    return path.join(await this.commonDir(cwd), APPLY_CHECKS_FILE);
  }

  private async readPendingChecks(cwd: string): Promise<PendingChecks | null> {
    try {
      const saved = JSON.parse(await fs.readFile(await this.pendingChecksFile(cwd), "utf8")) as Partial<PendingChecks> | null;
      if (!saved || typeof saved.from !== "string" || typeof saved.to !== "string" || !Array.isArray(saved.dirty)) return null;
      return { from: saved.from, to: saved.to, dirty: saved.dirty.filter((file): file is string => typeof file === "string"), at: Number(saved.at) || 0 };
    } catch {
      return null;
    }
  }

  private async writePendingChecks(cwd: string, checks: PendingChecks | null) {
    const file = await this.pendingChecksFile(cwd);
    if (!checks) {
      await fs.rm(file, { force: true });
      return;
    }
    const temp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(checks));
    await fs.rename(temp, file);
  }

  /**
   * An in-place apply (host swap or UI swap) whose checks never finished: the host died with it under way and this host
   * booted on `to` without its verdict. Reaching `to` proves only the move, so the checkout goes back to `from` and the
   * host starts again on it.
   */
  private async takeBackUncheckedApply(cwd: string, checks: PendingChecks, phase: string) {
    const why = `the host stopped during an in-place apply (${phase}) before its checks passed`;
    const left = await this.restoreCheckout(cwd, checks.from, checks.to, why, new Set(checks.dirty)).catch(errorMessage);
    if (!left) {
      await this.endApply(cwd);
      await this.writePendingChecks(cwd, null);
    }
    this.options.log("app-source.unchecked-apply-taken-back", {
      from: checks.from.slice(0, 12),
      to: checks.to.slice(0, 12),
      phase,
      restored: !left,
      ...(left ? { left } : {}),
    });
    if (left) return false;
    const reload = engineNative()?.core.reloadVm;
    if (reload) {
      reload();
    } else {
      const paths = (await git(cwd, ["diff", "--name-only", checks.from, checks.to])).split("\n").filter(Boolean);
      this.options.relaunch({ keepRuntime: !paths.includes(LAUNCHER_MANIFEST) });
    }
    return true;
  }

  private async endApply(cwd: string) {
    await this.writePendingChecks(cwd, null).catch((error: unknown) =>
      this.options.log("app-source.apply-journal-failed", { message: errorMessage(error) }),
    );
    const journal = await this.readApplyJournal(cwd).catch((error: unknown) => {
      this.options.log("app-source.apply-journal-failed", { message: errorMessage(error) });
      return undefined;
    });
    if (journal === null || journal === undefined) return;
    await this.writeApplyJournal(cwd, null).catch((error: unknown) =>
      this.options.log("app-source.apply-journal-failed", { message: errorMessage(error) }),
    );
  }

  private readonly ownGitDirs = new Map<string, string>();

  private async ownGitDir(cwd: string) {
    let dir = this.ownGitDirs.get(cwd);
    if (!dir) {
      dir = await checkoutMove.ownGitDir(this.gitIn(cwd));
      this.ownGitDirs.set(cwd, dir);
    }
    return dir;
  }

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

  private async armDeps(cwd: string, repair: Omit<DepsRepair, "at">) {
    await checkoutMove.oweDeps(await this.ownGitDir(cwd), repair);
    this.depsOwed = true;
    this.applyGen += 1;
  }

  private async dischargeDeps(cwd: string, why: string) {
    try {
      await checkoutMove.clearDeps(await this.ownGitDir(cwd));
      this.depsOwed = false;
      this.applyGen += 1;
    } catch (error) {
      this.options.log("app-source.deps-repair-clear-failed", { why, message: errorMessage(error) });
    }
  }

  private async repairDeps(cwd: string, why: string): Promise<boolean> {
    const startedAt = Date.now();
    const result = await checkoutMove
      .repairDeps(this.gitIn(cwd), await this.ownGitDir(cwd), () => {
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

  private async settleApply(cwd: string, launch: boolean) {
    this.applyJournal = undefined;
    const journal = await this.readApplyJournal(cwd);
    const checks = await this.readPendingChecks(cwd);
    if (checks) {
      const head = await git(cwd, ["rev-parse", "HEAD"]);
      const sameMove = !journal || (journal.from === checks.from && journal.to === checks.to);
      if (launch && head === checks.to && sameMove && journal?.phase !== "kept" && journal?.phase !== "taking-back") {
        if (await this.takeBackUncheckedApply(cwd, checks, journal?.phase ?? "settled by the launcher")) return false;
      } else if (!sameMove || head !== checks.to || journal?.phase === "kept") {
        await this.writePendingChecks(cwd, null);
      }
    }
    if (!journal) return this.repairDeps(cwd, launch ? "launch" : "settle");
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const { from, to, phase } = journal;
    const refused = phase !== "kept" && head === to && (await this.movesRefused(cwd, from, to));
    if (phase === "kept" || (head === to && launch && phase !== "taking-back" && !refused)) {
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
      left = await this.putBackMove(cwd, from, to, new Set(journal.dirty), `unfinished apply (${phase}), HEAD still the old version`, 1);
    } else if (head === to) {
      left = await this.restoreCheckout(
        cwd,
        from,
        to,
        `unfinished apply (${phase}) found ${launch ? "at launch" : "before an action"}`,
        new Set(journal.dirty),
      ).catch(errorMessage);
      if (!left) {
        await this.endApply(cwd);
        if (launch && refused) {
          this.options.log("app-source.refused-move-taken-back-at-launch", { from: from.slice(0, 12), to: to.slice(0, 12) });
          this.options.relaunch();
          return false;
        }
        const paths = (await git(cwd, ["diff", "--name-only", from, to])).split("\n").filter(Boolean);
        if (!launch && paths.length > 0) {
          await Promise.resolve()
            .then(() => this.options.applyRendererChanges(paths))
            .catch((error: unknown) =>
              this.options.log("app-source.renderer-refresh-failed", { message: errorMessage(error) }),
            );
        }
      }
    } else {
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

  private async momentPassed(recheck: Recheck, what: Disturbs): Promise<string | null> {
    if (what === "unseen") return null;
    const activity = await this.activeHostActivityReason();
    if (activity) return activity;
    if (await this.replyArriving(what === "restart" || what === "runtime")) return "A reply is arriving.";
    if (waitsForIdle(what)) {
      const idle = await this.idleFor();
      return idle.ms >= IDLE_MS ? null : idle.detail;
    }
    return await this.chatQuiet();
  }

  private async acceptedHead(cwd: string) {
    const gen = this.applyGen;
    if ((await this.readApplyJournal(cwd).catch(() => "unknown" as const)) !== null) return null;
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
    let startedAt = Date.now();
    try {
      const rendererCache = path.join(app.getPath("userData"), "Renderer Source Cache");
      const tidy = () => {
        startedAt = Date.now();
        return run(bunExecutable(), [script, cwd, "--renderer-cache", rendererCache], {
          cwd,
          timeoutMs: 10 * 60_000,
          background: true,
        });
      };
      // Never beside a source sync: the bun install it runs in the checkout links packages as it goes, and the walk
      // would delete the store folders of links it hasn't made yet (sucrase's @jridgewell/gen-mapping on Windows).
      const result = this.plainUpdater ? await this.plainUpdater.withSourceIdle(tidy) : await tidy();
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

  private async waitForHostQuiet(): Promise<{ waited: boolean; stillBusyReason: string | null }> {
    let busyReason = await this.activeHostActivityReason();
    if (!busyReason) return { waited: false, stillBusyReason: null };
    const startedAt = performance.now();
    this.hold(this.options.recordingOpen?.() ? "recording" : "busy");
    this.options.log("app-source.held-for-host-activity", { reason: busyReason });
    const rawWait = Number(process.env.STELLA_HOST_SWAP_QUIET_WAIT_MS);
    const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? rawWait : HOST_SWAP_QUIET_WAIT_MS;
    const until = startedAt + waitMs;
    while (!this.disposed && performance.now() < until && busyReason) {
      await delay(250);
      busyReason = await this.activeHostActivityReason();
    }
    this.hold(undefined);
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

  private hold(heldFor: AppSourceState["heldFor"]) {
    this.heldFor = heldFor;
    const { heldFor: _held, ...rest } = this.state;
    this.publish(heldFor ? { ...rest, heldFor } : rest);
  }

  private async waitForRecording() {
    if (!this.options.recordingOpen?.()) return;
    this.hold("recording");
    this.options.log("app-source.held-for-recording", {});
    const until = performance.now() + RECORDING_HOLD_MAX_MS;
    while (!this.disposed && performance.now() < until && this.options.recordingOpen?.()) await delay(500);
    this.hold(undefined);
  }

  private async waitForReply() {
    const replying = this.options.replying;
    if (!replying || !(await replying().catch(() => false))) return false;
    this.hold("reply");
    this.options.log("app-source.held-for-reply", {});
    const startedAt = performance.now();
    const until = startedAt + REPLY_HOLD_MAX_MS;
    while (!this.disposed && performance.now() < until && (await replying().catch(() => false))) await delay(500);
    this.hold(undefined);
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

  private publish(published: AppSourceState) {
    const next = this.options.installed ? this.withOwners(published) : published;
    this.state = next;
    if (this.relaunching) return;
    const json = JSON.stringify(next);
    if (json === this.publishedState) return;
    this.publishedState = json;
    this.options.broadcast(next);
  }

  // Whether Automatic updates will put a draft in by itself is decided here, as the state goes out, so it can never
  // disagree with the autoUpdate it is published with.
  private autoOwns(draft: AppSourceDraftOffer) {
    return (
      this.autoUpdateOn() &&
      !draft.problem &&
      !draft.userApplies &&
      !this.auto.isDone(this.draftAutoKey(draft)) &&
      this.auto.failures(this.draftAutoKey(draft)) < AUTO_SHOWN_AFTER_FAILURES
    );
  }

  /**
   * A draft made on an older version is tried again on each new version: one that conflicted with this one may merge
   * cleanly with the next.
   */
  private draftAutoKey(draft: { sha: string; stale?: boolean }) {
    return draft.stale ? `draft:${draft.sha}@${(this.knownHead ?? "").slice(0, 12)}` : `draft:${draft.sha}`;
  }

  private waitsFor(offer: AppSourceWaiting): AppSourceWaitsFor | undefined {
    const what = offer.kind === "draft" ? `draft:${offer.name}` : offer.key.slice(0, "version:".length + 12);
    const wait = this.waits.get(what) ?? this.waits.get(offer.kind === "draft" ? this.draftAutoKey(offer) : PLAIN_WAIT);
    if (wait?.idle) return "idle";
    return offer.adding ? this.refused.get(`wanted:${what}`) : undefined;
  }

  private withOwners(state: AppSourceState): AppSourceState {
    const autoUpdate = this.autoUpdateOn();
    let changed = state.autoUpdate !== autoUpdate;
    const waiting = state.waiting.map((entry) => {
      const waitsFor = this.waitsFor(entry);
      let offer = entry;
      if (waitsFor !== entry.waitsFor) {
        changed = true;
        const { waitsFor: _waitsFor, ...rest } = entry;
        offer = waitsFor ? { ...rest, waitsFor } : rest;
      }
      if (offer.kind !== "draft") return offer;
      const owned = this.autoOwns(offer);
      if (owned === (offer.byItself === true)) return offer;
      changed = true;
      const { byItself: _byItself, ...rest } = offer;
      return owned ? { ...rest, byItself: true as const } : rest;
    });
    const awaitsIdle = [...this.waits.values()].some((wait) => wait.idle);
    const awaitsApproval = [...this.waits.values()].some((wait) => wait.on === "approval");
    if (!changed && awaitsIdle === (state.awaitsIdle === true) && awaitsApproval === (state.awaitsApproval === true)) return state;
    const { awaitsIdle: _awaitsIdle, awaitsApproval: _approval, ...rest } = state;
    return { ...rest, autoUpdate, waiting, ...(awaitsIdle ? { awaitsIdle: true as const } : {}), ...(awaitsApproval ? { awaitsApproval: true as const } : {}) };
  }

  refresh(): Promise<void> {
    if (this.disposed || this.busy) return Promise.resolve();
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    // A refresh can be asked for from inside an update prepare's child scope (its progress); the loop serves every
    // refresh coalesced into it and wakes the auto-taker, so it runs outside the scope.
    const refreshing = outsideChildScope(() => (async () => {
      do {
        this.refreshAgain = false;
        try {
          const next = await this.withPlainOffer(() => this.readState());
          this.publish({
            ...next,
            busy: this.busy,
            ...(this.heldFor ? { heldFor: this.heldFor } : {}),
          });
          if (this.options.installed) this.pruneWaits();
          this.auto.wake();
        } catch (error) {
          this.options.log("app-source.refresh-failed", {
            message: errorMessage(error),
          });
        }
      } while (this.refreshAgain && !this.disposed);
    })()).finally(() => {
      this.refreshing = null;
    });
    this.refreshing = refreshing;
    return refreshing;
  }

  /**
   * On the plain path what Stella offers from upstream is the channel's newer finished release, not the checkout's
   * upstream ref (which follows the running release only as the source syncer catches up). The checkout being locked
   * or broken never hides that offer.
   */
  private async withPlainOffer(read: () => Promise<Omit<AppSourceState, "busy">>): Promise<Omit<AppSourceState, "busy">> {
    if (!this.plainUpdater || !(await this.onPlainPath())) return read();
    const offer = this.plainUpdater.offered();
    const upstream: AppSourceState["upstream"] = offer ? { status: "ahead", count: 1, subject: "" } : NO_UPSTREAM;
    try {
      return { ...(await read()), upstream };
    } catch (error) {
      this.options.log("app-source.refresh-checkout-unreadable", { message: errorMessage(error) });
      const { busy: _busy, ...last } = this.state;
      return { ...last, upstream, developerCheckout: false, autoUpdate: this.autoUpdateOn() };
    }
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
        "--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(subject)",
        ...refPatterns,
      ]),
    ]);
    const knownRefs = new Map<string, KnownRef>();
    const draftLines: Array<{ refname: string; sha: string; subject: string; date: number }> = [];
    for (const line of refsOut.split("\n")) {
      if (!line) continue;
      const [refname = "", sha = "", seconds = "", subject = ""] = line.split("\0");
      if (!refname || !sha) continue;
      knownRefs.set(refname, { sha, subject });
      if (refname.startsWith(DRAFT_REF_PREFIX)) {
        draftLines.push({ refname, sha, subject, date: (Number(seconds) || 0) * 1000 });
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
    const superseded: Array<{ name: string; sha: string }> = [];
    const alreadyIn: Array<{ name: string; sha: string; version: string }> = [];
    const [draftCandidates, recentRows, upstreamOffer] = await Promise.all([
      Promise.all(
        draftLines.map(async ({ refname, sha, subject, date }): Promise<FoundDraft | null> => {
          const name = refname.slice(DRAFT_REF_PREFIX.length);
          if (!isDraftName(name) || inProgress.has(refname) || sha === head) return null;
          const ahead = await this.isAncestorCached(cwd, head, sha);
          if (!ahead && (await this.isAncestorCached(cwd, sha, head))) return null;
          if (!ahead && isStellaDraft(name) && (await this.bringsOnlyMerges(cwd, head, sha))) {
            superseded.push({ name, sha });
            return null;
          }
          const [agentId, shape] = await Promise.all([
            this.agentOf(cwd, DRAFT_AGENTS_DIR, name),
            this.draftShape(cwd, head, sha),
          ]);
          const userApplies = await this.userApplies(cwd, name, agentId ?? undefined);
          if (!ahead && !userApplies && !isStellaDraft(name)) {
            const found = this.inVersion(cwd, head, sha);
            if (!found) return null;
            if (found.version) {
              alreadyIn.push({ name, sha, version: found.version });
              return null;
            }
          }
          return {
            name,
            subject,
            sha,
            date,
            stale: !ahead,
            ...(agentId ? { agentId } : {}),
            ...(userApplies ? { userApplies: true } : {}),
            ...shape,
          };
        }),
      ),
      this.readRecentCached(cwd, head, upstreamTip),
      (async () =>
        this.upstreamTracked ? await this.offerFrom(cwd, head, UPSTREAM_REF, null, knownRefs) : null)(),
    ]);
    const drafts = draftCandidates.filter((draft): draft is FoundDraft => draft !== null);
    await this.pruneRejections(cwd, tips);
    if (superseded.length > 0) await this.dropSupersededDrafts(cwd, superseded);
    for (const draft of alreadyIn) await this.retireInVersion(cwd, draft.name, draft.sha, draft.version);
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
      job: Omit<PrepareJob, "head" | "identityEnv" | "clean">,
      keys: string[],
    ) => {
      const gate = await this.releaseGate(cwd, head, job.tip, "prepare");
      if (!gate.ok) {
        // Nothing that carries upstream code this install can't verify is ever offered: its Update could only fail.
        const logged = `prepare-refused:${job.tip}:${gate.version}:${gate.why}`;
        if (this.releaseLogged.has(logged)) return false;
        if (this.releaseLogged.size >= 64) this.releaseLogged.clear();
        this.releaseLogged.add(logged);
        this.options.log("app-source.release-signature-prepare-refused", {
          tip: job.tip.slice(0, 12),
          version: gate.version.slice(0, 12),
          why: gate.why,
        });
        return false;
      }
      // Skipping one only spares it preparing; it is still listed (under skipped) only when it could go in.
      if (keys.some((key) => skippedNow.has(key))) return true;
      const clean = gate.ok && job.lane === "version" ? await this.cleanRelease(cwd, head, job, gate) : undefined;
      jobs.push({
        ...job, head, identityEnv, ...(clean ? { clean } : {}),
        stageEngine: async (launcher, signal) => this.plainUpdater?.stageMatchingEngine(launcher, signal),
        verifyParents: () => this.verifiedForkParents(head, job.tip),
        verifyChange: async (tree, signal) => {
          const verify = this.options.verifyAppChange;
          if (!verify || !this.options.installed || !this.options.beforeAction) return null;
          await this.options.beforeAction(cwd);
          if (await git(cwd, ["for-each-ref", "--format=%(refname)", "refs/replace/"])) return null;
          return verifyChange(cwd, job.tip, tree, verify, signal);
        },
      });
      return await this.preparer.isReady(head, job.tip, job.resolve, job.lane);
    };
    const shown: FoundDraft[] = [];
    for (const draft of drafts) {
      const prepared = await preparedFor(
        {
          tip: draft.sha,
          ref: `${DRAFT_REF_PREFIX}${draft.name}`,
          subject: draft.subject,
          trustIdenticalTree: false,
          lane: `draft:${draft.name}`,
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
    // While the channel offers a finished release on the plain path, that is what Update takes (applyUpstream): building
    // the same release here by git, packages and a build would only spend the computer's time on every release.
    const plainOffered = this.plainUpdater && (await this.onPlainPath()) ? this.plainUpdater.offered() : null;
    const version =
      !plainOffered && upstreamOffer?.real && (await this.releaseGate(cwd, head, upstreamOffer.tip, "offer")).ok ? upstreamOffer.tip : null;
    let offeredAccountTarget: string | null = null;
    let preparing: AppSourcePreparing | null = null;
    let offeredPhase: AppSourceService["offeredPhase"] = "other";
    if (version) {
      const target = await this.updateTarget(cwd, head, version);
      const resolve = target.ref === UPSTREAM_REF ? await this.resolveLevel(head, version, target.tip) : "none";
      const ready = await preparedFor(
        {
          tip: target.tip,
          ref: target.ref,
          subject: `${UPSTREAM_MERGE_SUBJECT} ${version.slice(0, 12)}`,
          trustIdenticalTree: true,
          resolve,
          lane: "version",
        },
        [`version:${version}`],
      );
      if (ready && target.ref !== UPSTREAM_REF) offeredAccountTarget = `${head}:${target.tip}`;
      if (!ready) preparing = this.preparer.progressFor(head, target.tip);
      offeredPhase = ready ? "other" : preparing?.merge ? "merge" : "preparing";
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
        // Merges without a conflict, but doesn't build or start together with the person's changes: shown as what it is.
        if (ready && record?.to && record.gate && !record.gate.ok) conflicts = { files: [], why: "unsure" };
      }
      if (ready && (target.ref === UPSTREAM_REF || (installsItself(record) && (record.verifiedChange || record.verifiedMerge)))) this.autoVersion = version;
    }
    const wantedVersion =
      version !== null &&
      intent.wanted.some((entry) => entry.kind === "version" && entry.version === version);
    const forkReady =
      forkRef && forkOffer?.real
        ? await preparedFor(
            {
              tip: forkOffer.tip,
              ref: forkRef,
              subject: `${REMOTE_MERGE_SUBJECT} ${forkOffer.tip.slice(0, 12)}`,
              trustIdenticalTree: false,
              lane: "fork",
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
    const wanted = pendingVersion(intent);
    const autoWanted = version !== null && wanted?.version === version && wanted.auto === true;
    if (autoWanted && wanted.task && updateDraft && this.autoUpdateOn() && !skippedNow.has(`version:${version}`)) {
      await this.shareReadyTaskMerge(version, head, updateDraft);
    }
    const autoReady = autoWanted && (updateDraft !== undefined || this.versionReady === version);
    if (versionTip || updateDraft) {
      const agentId =
        updateDraft?.agentId ??
        (pending?.from === "upstream" ? pending.agent?.threadId : undefined);
      const adding = merging === "upstream" || (wantedVersion && !autoReady);
      const clash = conflicts && !updateDraft && merging !== "upstream" && !wantedVersion ? conflicts : undefined;
      const automatic = this.autoHandlesVersion(version, intent);
      const byItself = adding ? autoWanted : clash !== undefined && automatic;
      const ready = updateDraft !== undefined || (version !== null && this.versionReady === version);
      const autoPending =
        (ready && automatic) ||
        (autoReady && version !== null && this.auto.failures(`wanted:version:${version.slice(0, 12)}`) < AUTO_SHOWN_AFTER_FAILURES);
      offered.push({
        kind: "version",
        key: `version:${versionTip ?? updateDraft!.sha}`,
        adding,
        ...(updateDraft ? { draft: updateDraft.name } : {}),
        ...(agentId ? { agentId } : {}),
        ...(clash ? { conflicts: clash } : {}),
        ...(byItself ? { byItself: true as const } : {}),
        ...(autoPending ? { autoPending: true as const } : {}),
      });
    }
    // On the plain path the channel's finished release, once staged, is the version waiting: its row's Update puts it in
    // (applyUpstream), which matters most where it holds its restart for the open window (Linux) until someone does.
    if (!versionTip && !updateDraft && plainOffered?.staged && !plainOffered.preparing) {
      const candidate = this.plainCandidate();
      offered.push({
        kind: "version",
        key: `version:${plainOffered.commit}`,
        adding: false,
        ...(candidate && this.auto.failures(candidate.key) < AUTO_SHOWN_AFTER_FAILURES ? { autoPending: true as const } : {}),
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
      const includedIn = await this.includingDraft(cwd, draft, shown);
      const taskRunning = draft.agentId !== undefined && await this.draftTaskRunning(draft.agentId);
      offered.push({
        kind: "draft",
        key: `draft:${draft.sha}`,
        adding:
          (merging === "draft" && holdsDraft(pending, draft.name)) ||
          (!draft.stale &&
            intent.wanted.some((entry) => entry.kind === "draft" && entry.name === draft.name)),
        summary: subject || draft.name,
        ...rest,
        ...(includedIn ? { includedIn } : {}),
        ...(taskRunning ? { taskRunning: true as const } : {}),
      });
    }
    for (const member of pending?.from === "draft" ? mergeMembers(pending) : []) {
      if (!merge?.open.has(member.draft) || offered.some((offer) => offer.kind === "draft" && offer.name === member.draft)) continue;
      const [seconds = "", subject = ""] = (
        await gitRaw(cwd, ["log", "-1", "--format=%ct%x00%s", `${DRAFT_REF_PREFIX}${member.draft}`])
      ).stdout
        .trim()
        .split("\0");
      const agentId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, member.draft);
      offered.push({
        kind: "draft",
        key: `draft:${member.tip}`,
        adding: true,
        name: member.draft,
        summary: subject || member.draft,
        sha: member.tip,
        date: (Number(seconds) || 0) * 1000,
        stale: true,
        files: 0,
        restart: false,
        interfaceOnly: false,
        ...(agentId ? { agentId } : {}),
      });
    }
    this.offeredKeys = offered.map((offer) => offer.key);
    this.offeredVersion = version;
    this.offeredAccountTarget = offeredAccountTarget;
    this.offeredPhase = offeredPhase;
    const skipped = skippedNow;
    await this.pruneWanted(cwd, head, intent, drafts, worktrees);
    const arrived =
      intent.arrived &&
      (await this.isAncestorCached(cwd, intent.arrived.revert ?? intent.arrived.sha, head).catch(() => false))
        ? intent.arrived
        : null;
    return {
      ...(arrived && !(this.wentBackUnknown && !arrived.change) && Date.now() - arrived.at < WANTED_MAX_AGE_MS
        ? {
            arrived: {
              sha: arrived.sha,
              from: arrived.from,
              ...(arrived.change ? { change: arrived.change } : {}),
              date: arrived.at,
              undone: Boolean(arrived.revert),
              flip: arrived.revert ?? arrived.sha,
              ...(arrived.own ? { own: true as const } : {}),
              ...(arrived.quiet ? { quiet: true as const } : {}),
            },
          }
        : {}),
      ...(this.wentBack && !(arrived && arrived.at > this.wentBack.date) ? { wentBack: this.wentBack } : {}),
      remote: remote
        ? { status: remote.status, count: remote.count }
        : { status: "none", count: 0 },
      upstream: upstream ?? NO_UPSTREAM,
      recent,
      developerCheckout: false,
      autoUpdate: this.autoUpdateOn(),
      ...(this.notShared ? { notShared: this.notShared } : {}),
      ...(this.releaseRefused
        ? { releaseRefused: { version: this.releaseRefused.version, why: releaseRefusalKind(this.releaseRefused.why) } }
        : {}),
      waiting: offered.filter((offer) => offer.adding || !skipped.has(offer.key)),
      skipped: offered.filter((offer) => !offer.adding && skipped.has(offer.key)),
      ...(pending ? { merging: { from: pending.from, draft: pending.draft } } : {}),
      ...(preparing && !pending ? { preparing } : {}),
    };
  }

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

  private async saveIntent(change: (intent: UpdateIntent) => void | boolean) {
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
        if (!this.automaticAllowed(entry, intent)) {
          off = true;
          return false;
        }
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
        const merging = holdsDraft(this.merge, entry.name);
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
            quiet: true,
          };
        }
      });
    }
  }

  private async updateTarget(cwd: string, head: string, version: string) {
    const result = this.updates.get(version)?.result ?? null;
    const own = result ? await this.preparer.peek(head, version) : null;
    if (result && /^[0-9a-f]{40}$/.test(result.sha) && own?.to !== result.sha) {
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

  private async fetchResult(version: string, sha: string) {
    if (this.fetchingResult === sha || this.disposed) return;
    const wait = this.resultWait.get(sha);
    if (wait && steadyNow() < wait.at) return;
    this.fetchingResult = sha;
    const cwd = this.options.stellaAppDir;
    let found = false;
    try {
      const fork = (await this.sourceAccess({ lookForFork: true }))?.fork ?? (await this.shareAccess(cwd, false));
      if (!fork) return;
      if (fork.share) await fork.share.sync();
      for (const tag of [updateResultObjectTag(sha), updateResultTag(version)]) {
        const fetched = await this.fetchArtifacts(cwd, fork, [`+refs/tags/${tag}:${RESULT_REF}`, PROOF_FETCH], "update-result", FORK_NEGOTIATION_TIPS).then(
          () => null,
          (error: unknown) => errorMessage(error),
        );
        if (fetched !== null) {
          this.options.log("app-source.update-result-fetch-failed", { tag: tag.split("/")[0], message: fetched.slice(-300) });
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
    const merged = Boolean(record.to && record.tip === version && record.resolvedBy && record.gate?.ok);
    const gaveUp = !record.to && record.resolve === "model";
    if (!merged && !gaveUp) return;
    const update = this.updates.get(version) ?? null;
    if ((update?.result && !this.recordedAsMine(update.result, record.to)) || (gaveUp && !this.ownsMerge(version))) return;
    await this.publishResultOnce(version, head, merged ? record.to : null, record.unresolved);
  }

  private publishResultOnce(version: string, base: string, to: string | null, unresolved?: string[]) {
    const key = `${version}:${to ?? "unresolved"}`;
    const existing = this.reported.get(key);
    if (existing) return existing;
    const publishing = this.publishResult(version, base, to, unresolved).then((ok) => {
      if (!ok && this.reported.get(key) === publishing) this.reported.delete(key);
    });
    this.reported.set(key, publishing);
    return publishing;
  }

  private recordedAsMine(result: { sha: string; deviceId: string }, to: string | null | undefined) {
    return Boolean(to) && result.sha === to && result.deviceId === this.options.getDeviceId?.();
  }

  private async publishResult(version: string, base: string, to: string | null, unresolved?: string[]) {
    const me = this.options.getDeviceId?.();
    const baseUrl = this.backendUrl();
    if (!me || !baseUrl || !this.options.hasConnectedAccount()) return false;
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
      const fork = to ? await this.forkAccess() : null;
      if (to) {
        if (!fork) throw new Error("No fork to share the merged version through.");
        await git(
          this.options.stellaAppDir,
          ["push", "--quiet", fork.remote, `+${to}:refs/tags/${updateResultObjectTag(to)}`,
            ...await this.changeProof(to, true)],
          { env: pushEnv(fork.token), timeoutMs: 5 * 60_000 },
        );
        if (fork.share) await fork.share.publish(accountDeviceName());
      }
      const { update: next } = await record();
      this.noteUpdate(next);
      if (to && fork) {
        if (next.result?.sha !== to || next.result.deviceId !== me) {
          this.options.log("app-source.update-share-superseded", { version: version.slice(0, 12) });
          return true;
        }
        await git(
          this.options.stellaAppDir,
          ["push", "--quiet", fork.remote, `+${to}:refs/tags/${updateResultTag(version)}`],
          { env: pushEnv(fork.token), timeoutMs: 5 * 60_000 },
        );
        if (fork.share) await fork.share.publish(accountDeviceName());
        this.noteUpdate((await record()).update);
      }
      this.options.log("app-source.update-shared", { version: version.slice(0, 12), merged: Boolean(to) });
      return true;
    } catch (error) {
      this.options.log("app-source.update-share-failed", { message: errorMessage(error) });
      return false;
    }
  }

  private async shareReadyTaskMerge(version: string, head: string, draft: FoundDraft) {
    if (draft.problem || draft.userApplies || draft.name !== mergeDraftName(version)) return;
    const update = this.updates.get(version);
    if (update?.result || update?.preparer?.base !== head || this.mergeFor(version, head) !== "mine") return;
    const prepared = await this.preparer.peek(head, draft.sha);
    if (!installsItself(prepared) || prepared.to !== draft.sha) return;
    if (!(await this.isAncestorCached(this.options.stellaAppDir, version, draft.sha))) return;
    void this.publishResultOnce(version, head, draft.sha);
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
    await Promise.race([this.publishResultOnce(version, base, to), delay(6_000)]);
  }

  private noteUpdate(update: AppSourceUpdate) {
    this.updates.set(update.version, update);
  }

  private onUpdate(view: AppSourceViews["appSource.update"]["result"]) {
    if (view.autoUpdate !== undefined) this.onAccountAutoUpdate(view.autoUpdate);
    const before = JSON.stringify([...this.updates.values()]);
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
      this.resultWait.clear();
      void this.refresh();
    }
  }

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
      if (!take || !(await isAncestor(cwd, request.version, take.version))) take = request;
    }
    const seen = pendingVersion(await this.loadIntent());
    const wanted = take && !(await this.movesBack(seen, { kind: "version", version: take.version })) ? take : null;
    const upstream = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`])).stdout.trim();
    let raced = false;
    const saved = await this.saveIntent((current) => {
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
    } catch (error) {
      // What's owed is kept in the checkout; without one yet (a new install, a source that couldn't be fetched) nothing is.
      this.options.log("app-source.announce-failed", { message: errorMessage(error) });
    } finally {
      this.announcing = false;
    }
  }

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

  private wantedCandidate(state: AppSourceState): AutoCandidate | null {
    const intent = this.intent;
    if (!intent || intent.wanted.length === 0) return null;
    let action: ((approved: string | null | undefined) => Promise<AppSourceActionResult>) | null = null;
    let chosen: Wanted | null = null;
    let applies: (() => Promise<string | null>) | null = null;
    let auto = false;
    let dispatches = false;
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
        const offer = state.waiting.find(
          (candidate): candidate is AppSourceDraftOffer =>
            candidate.kind === "draft" && candidate.name === entry.name && !candidate.stale,
        );
        const above = offer?.includedIn;
        // Built on by another that was asked for too: that one brings both, in one go.
        if (above && intent.wanted.some((other) => other.kind === "draft" && other.name === above)) continue;
        const ready = merge || offer !== undefined;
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
        const impact = to ? await this.disrupts(to).catch(() => "restart" as const) : "restart";
        const restart = impact === "restart";
        const moment = await this.autoMoment(key, impact, label);
        if (auto && !this.automaticAllowed(tried)) return;
        if (!moment) return;
        this.options.log("app-source.auto-update", { what: label, restart, moment });
      } else if (!(await this.autoMoment(key, null, label))) {
        return;
      }
      const result = await run(approved);
      if (result.ok || result.reason !== "in-progress") this.options.log("app-source.wanted-applied", {
        what: label,
        ok: result.ok,
        ...(result.ok ? {} : { error: result.error }),
      });
      if (!result.ok && auto && !this.automaticAllowed(tried)) return;
      if (result.ok) {
        this.auto.forget(key);
        this.refused.delete(key);
      } else if (RETRYABLE.has(result.reason ?? "unexpected")) {
        const { failures, inMs } = this.retryUpdate(key, result);
        if (givesUp && failures >= AUTO_SHOWN_AFTER_FAILURES) {
          this.auto.forget(key);
          if (tried.kind === "version") this.options.onUpdateFailed?.(tried.version, "gave_up");
          this.options.log("app-source.auto-merge-given-up", { what: label, failures });
          await drop();
          return;
        }
        if (failures) this.options.log("app-source.wanted-retry", { what: label, failures, inMs });
      } else {
        this.auto.forget(key);
        if (tried.kind === "version") this.options.onUpdateFailed?.(tried.version, updateFailureCause(result.reason));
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

  private async noteArrived(entry: Wanted | undefined, to: string) {
    const cwd = this.options.stellaAppDir;
    const held: Wanted[] = [];
    for (const other of (await this.loadIntent()).wanted) {
      if (other.kind === "version" && (await isAncestor(cwd, other.version, to))) held.push(other);
    }
    await this.saveIntent((intent) => {
      if (entry?.kind === "version") {
        intent.arrived = {
          sha: to,
          version: entry.version,
          from: entry.from?.device ?? null,
          at: Date.now(),
        };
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

  updateWait(): { version: string; cause: UpdateWaitCause; prepare?: UpdatePrepareFailure } | null {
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
    const prepare = this.knownHead ? this.preparer.lastFailure(this.knownHead) : undefined;
    return { version, cause, ...(prepare ? { prepare } : {}) };
  }

  runningRelease(): string | null {
    return this.plainUpdater?.runningRelease ?? null;
  }

  updateSettled(): boolean {
    const journal = this.applyJournal;
    return (
      !this.disposed &&
      !this.busy &&
      this.depsOwed !== true &&
      (journal === null || journal?.phase === "kept")
    );
  }

  // Keep the offer and any saved Update click. Admission delays have their own budget;
  // they never count toward giving up on a merge or marking a draft broken.
  private retryUpdate(key: string, result: AppSourceActionResult) {
    if (!result.ok && result.reason === "in-progress") {
      const { refusals, inMs } = this.auto.defer(key);
      void this.noteRefused(key);
      if (refusals === 1) {
        this.options.log("app-source.update-deferred", { key, refusals, inMs, reason: result.error.slice(0, 200) });
      }
      return { failures: 0, inMs };
    }
    this.refused.delete(key);
    return this.auto.retry(key);
  }

  private async noteRefused(key: string) {
    const why = this.options.recordingOpen?.() ? "recording" : (await this.replyArriving(true)) ? "reply" : "busy";
    if (this.refused.size > 32) this.refused.clear();
    this.refused.set(key, why);
    this.publish(this.state);
  }

  private plainCandidate(): AutoCandidate | null {
    const plain = this.plainUpdater;
    const offer = plain?.offered();
    if (!plain || !offer?.staged || !this.autoUpdateOn() || this.plainVerdict?.plain !== true) return null;
    const key = `plain:${offer.commit}`;
    if (this.auto.isDone(key)) return null;
    return {
      key,
      run: async () => {
        // A release that swaps into the window waits like any interface change; one that restarts waits for a moment
        // a restart can take (never one that would move the window or interrupt a call).
        const impact = (await plain.disturbs().catch(() => null)) ?? "restart";
        if (!(await this.autoMoment(key, impact, PLAIN_WAIT))) return;
        const result = await this.applyPlain(true);
        // Taken, or one only the person may take (a version the supervisor went back from): not tried again by itself.
        if (result.ok || /went back from this version/.test(result.error ?? "")) {
          this.auto.finish(key);
          return;
        }
        const { failures, inMs } = this.retryUpdate(key, result);
        if (failures) this.options.log("app-source.auto-update-retry", { version: offer.commit.slice(0, 12), failures, inMs, how: "plain" });
      },
    };
  }

  private versionCandidate(): AutoCandidate | null {
    if (this.plainUpdater && (this.plainVerdict?.plain === true || (this.plainUpdater.runsFromSlot && this.plainVerdict === null))) {
      return this.plainCandidate();
    }
    const version = this.autoVersion;
    if (!version || !this.autoOffer(version)) return null;
    const intent = this.intent;
    if (!intent || !this.autoUpdateOn() || intent.wanted.length > 0 || intent.autoDone.includes(version)) return null;
    return {
      key: `version:${version}`,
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

  private autoHandlesVersion(version: string | null, intent: UpdateIntent) {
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

  private async attemptAutoUpdate(version: string) {
    const offer = this.autoOffer(version);
    if (this.busy || this.state.merging || this.autoVersion !== version || !offer) return;
    const cwd = this.options.stellaAppDir;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const target = offer.draft ? null : await this.updateTarget(cwd, head, version);
    const record = target ? await this.preparer.peek(head, target.tip) : null;
    if (!offer.draft && !record) return;
    if (target && target.ref !== UPSTREAM_REF && !installsItself(record)) return;
    await this.takeAutoUpdate(version, offer, record);
  }

  private async takeAutoUpdate(
    version: string,
    offer: Extract<AppSourceWaiting, { kind: "version" }>,
    record: PreparedUpdate | null,
  ) {
    const entry: Wanted = { kind: "version", version, from: null, at: Date.now(), auto: true };
    if (installsItself(record)) {
      const key = `version:${version}`;
      const impact = await this.disrupts(record.to).catch(() => null);
      const restart = impact === "restart";
      let moment: Moment | null = null;
      if (impact === null) this.auto.wait(key, AUTO_UPDATE_POLL_MS);
      else moment = await this.autoMoment(key, impact, `version:${version.slice(0, 12)}`);
      if (!this.autoUpdateOn() || !moment) return;
      this.options.log("app-source.auto-update", { version: version.slice(0, 12), restart, moment });
      this.publish({
        ...this.state,
        waiting: this.state.waiting.map((other) => (other.key === key ? { ...other, adding: true } : other)),
      });
      const approved = record.to;
      await this.saveIntent((intent) => {
        intent.autoTaking = version;
      });
      const result = await this.exclusive((cwd) => this.takeUpstream(cwd, version, { wanted: entry, approved }));
      if (result.ok || result.reason !== "in-progress") this.options.log("app-source.auto-update-done", {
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

  private async settleAuto(version: string, result: AppSourceActionResult) {
    if (this.disposed) {
      return;
    }
    const key = `version:${version}`;
    const stopped = !this.autoUpdateOn() && (!result.ok || result.background === true);
    if (stopped) this.options.log("app-source.auto-update-stopped", { version: version.slice(0, 12), at: "settle" });
    if (stopped || (!result.ok && RETRYABLE.has(result.reason ?? "unexpected"))) {
      if (!stopped) {
        const { failures, inMs } = this.retryUpdate(key, result);
        if (failures) this.options.log("app-source.auto-update-retry", { version: version.slice(0, 12), failures, inMs });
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
    if (!result.ok || stopped) void this.refresh();
  }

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

  async setAutoUpdate(on: boolean): Promise<AppSourceActionResult> {
    if (!this.options.installed) {
      return { ok: false, error: checkoutRefusal().message, reason: "unavailable" };
    }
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
        if (!ok) void this.refresh();
      }
    }
  }

  private autoUpdateOn() {
    if (this.autoUpdateTurningOff > 0) return false;
    return this.accountAutoUpdate ?? this.intent?.autoUpdate ?? true;
  }

  private automaticAllowed(entry: Wanted | undefined, intent = this.intent) {
    if (!entry || !entry.auto) return true;
    if (this.autoUpdateOn()) return true;
    if (entry.kind === "draft") return false;
    return Boolean(
      intent?.wanted.some((other) => other.kind === "version" && other.version === entry.version && !other.auto),
    );
  }

  private async followAutoUpdate(on: boolean): Promise<boolean> {
    const saved = await this.saveIntent((intent) => {
      if (intent.autoUpdate === on) return false;
      intent.autoUpdate = on;
    });
    if (!saved && this.accountAutoUpdate === null) return false;
    if (!on) {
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
      if (value !== before) {
        // There may be no checkout yet to keep it in; it holds for this run, and the account sends it again at the next start.
        void this.followAutoUpdate(value).catch((error: unknown) =>
          this.options.log("app-source.auto-update-follow-failed", { message: errorMessage(error) }),
        );
      }
      return;
    }
    if (this.autoUpdateSeeded) return;
    this.autoUpdateSeeded = true;
    void this.loadIntent()
      .then((intent) => (intent.autoUpdate === false ? this.setAutoUpdate(false) : null))
      .catch((error: unknown) =>
        this.options.log("app-source.auto-update-seed-failed", { message: errorMessage(error) }),
      );
  }

  private accountCandidate(): AutoCandidate | null {
    const change = this.accountChange;
    if (!change) return null;
    const key = `account:${change.head}:${change.tip}`;
    return { key, run: () => this.attemptAccountChange(change, key) };
  }

  private async attemptAccountChange(change: NonNullable<AppSourceService["accountChange"]>, key: string) {
    const current = this.accountChange;
    if (current?.tip !== change.tip || current.head !== change.head) return;
    if (this.busy || this.state.merging) return;
    const record = await this.preparer.peek(change.head, change.tip);
    // Auto-update and account-sent requests are not local approval. Keep the Update action
    // available, but never let the idle timer approve untrusted or subsequently revoked code.
    const requireClick = () => {
      this.auto.finish(key);
      const now = Date.now();
      this.waits.set(`account:${change.tip.slice(0, 12)}`, { key, idle: true, on: "approval", since: now, loggedAt: now });
      this.options.log("app-source.update-waiting", { what: `account:${change.tip.slice(0, 12)}`, waitingOn: "approval" });
      this.publish(this.state);
    };
    if (!installsItself(record) || (!record.verifiedChange && !record.verifiedMerge) || !this.autoUpdateOn()) return requireClick();
    const impact = await this.disrupts(record.to).catch(() => "restart" as const);
    const moment = await this.autoMoment(key, impact, `account:${change.tip.slice(0, 12)}`);
    if (!moment) return;
    this.options.log("app-source.account-change", { tip: change.tip.slice(0, 12), restart: impact === "restart", moment });
    const result = await this.exclusive((cwd) => this.takeAccount(cwd, change, record.to));
    if (!result.ok && result.reason === "nothing" && this.accountChange?.tip === change.tip) return requireClick();
    if (!result.ok && RETRYABLE.has(result.reason ?? "unexpected")) {
      const { failures, inMs } = this.retryUpdate(key, result);
      if (failures) this.options.log("app-source.account-change-retry", { tip: change.tip.slice(0, 12), failures, inMs });
    } else {
      this.auto.finish(key);
    }
    if (result.ok || result.reason !== "in-progress") this.options.log("app-source.account-change-done", {
      tip: change.tip.slice(0, 12),
      ok: result.ok,
      ...(result.ok ? { background: result.background === true } : { reason: result.reason, error: result.error }),
    });
  }

  private async noteChangeArrived(change: { named: string; summary: string; device: string }) {
    return await this.saveIntent((intent) => {
      intent.arrived = { sha: change.named, from: change.device || null, change: change.summary, at: Date.now() };
    });
  }

  private async mergeChangeFile(cwd: string, draft: string) {
    return path.join(await this.commonDir(cwd), MERGE_CHANGES_DIR, draft);
  }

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
    if (!change) this.options.log("app-source.merged-change-invalid", { draft });
    return change;
  }

  private async noteNamedChange(cwd: string, to: string, change: MergedChange) {
    const holds = (await isAncestorStrict(cwd, change.named, to)) && (await isAncestorStrict(cwd, change.tip, to));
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

  private async settleReceipt(cwd: string, from: string, to: string, receipt: Receipt | undefined) {
    if (!receipt) return true;
    try {
      if (receipt.change && !(await this.noteNamedChange(cwd, to, receipt.change))) return false;
      const { draft, draftTip } = receipt;
      if (draft && draftTip) {
        if (isRemoteMergeDraft(draft)) await fs.rm(await this.mergeChangeFile(cwd, draft), { force: true });
        const agentId = await this.agentOf(cwd, DRAFT_AGENTS_DIR, draft);
        const below = isStellaDraft(draft) || to !== draftTip ? [] : await this.draftsBelow(cwd, draft, from, to);
        let base = from;
        for (const other of below) {
          if (other.tip === base || other.tip === to) continue;
          await this.rememberAgent(cwd, other.name, other.tip, false, base);
          base = other.tip;
        }
        const dropped = await this.dropDraftBranch(cwd, draft, draftTip);
        if (!isStellaDraft(draft)) {
          await this.rememberAgent(cwd, draft, to, dropped, base);
          for (const other of below) await this.dropDraftBranch(cwd, other.name, other.tip);
          const summary = await git(cwd, ["log", "-1", "--format=%s", draftTip]);
          await this.saveIntent((intent) => {
            intent.arrived = { sha: to, from: null, change: summary, own: true, at: Date.now() };
          });
        }
        else if (agentId) await this.writeChange(cwd, to, agentId, false);
      }
      return true;
    } catch (error) {
      this.options.log("app-source.receipt-failed", { to: to.slice(0, 12), message: errorMessage(error) });
      return false;
    }
  }

  /** The other finished drafts `draft` was built on, oldest first: it brought them in, each stays a change of its own. */
  private async draftsBelow(cwd: string, draft: string, from: string, to: string) {
    const [line, refs, worktrees] = await Promise.all([
      git(cwd, ["rev-list", "--reverse", "--first-parent", `${from}..${to}`]),
      git(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)", DRAFT_REF_PREFIX]),
      this.listWorktreesFast(cwd),
    ]);
    const order = line.split("\n").filter(Boolean);
    const found: Array<{ name: string; tip: string; at: number }> = [];
    for (const entry of refs.split("\n").filter(Boolean)) {
      const [ref = "", tip = ""] = entry.split("\0");
      const name = ref.slice(DRAFT_REF_PREFIX.length);
      const at = order.indexOf(tip);
      if (at < 0 || name === draft || !isDraftName(name) || isStellaDraft(name)) continue;
      if (worktrees.some((tree) => tree.branch === ref)) continue;
      found.push({ name, tip, at });
    }
    return found.sort((a, b) => a.at - b.at);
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

  private async disrupts(to: string): Promise<Disturbs> {
    const cwd = this.options.stellaAppDir;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const key = `${head}:${to}`;
    const known = this.disruptions.get(key);
    if (known !== undefined) return known;
    const paths = (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", head, to]))
      .split("\0")
      .filter(Boolean);
    const cls = await classifyChangeSet(cwd, head, to, paths, undefined, { canonical: true });
    if (this.options.handoff?.allows(to, cls)) return this.unseenHere(disturbs(cls, true));
    const what = this.unseenHere(disturbs(cls, false));
    if (!(cls.mode === "restart" && cls.transient)) {
      this.disruptions.set(key, what);
    }
    return what;
  }

  private async draftDisrupts(sha: string): Promise<Disturbs> {
    const cwd = this.options.stellaAppDir;
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const key = `draft:${head}:${sha}`;
    const known = this.disruptions.get(key);
    if (known !== undefined) return known;
    const paths = (await git(cwd, ["diff", "--name-only", "-z", "--no-renames", `${head}...${sha}`]))
      .split("\0")
      .filter(Boolean);
    const cls = await classifyChangeSet(cwd, head, sha, paths, undefined, { canonical: false });
    if (this.options.handoff?.allows(sha, cls)) return this.unseenHere(disturbs(cls, true));
    const what = this.unseenHere(disturbs(cls, false));
    if (!(cls.mode === "restart" && cls.transient)) this.disruptions.set(key, what);
    return what;
  }

  /** An extensions-only change is unseen only where the running runtime can take it in place; elsewhere a new worker takes over. */
  private unseenHere(what: Disturbs): Disturbs {
    if (what !== "unseen") return what;
    return this.liveExtensionsDir(this.options.stellaAppDir, `${this.options.updateScratchDir}-workers`) ? "unseen" : "runtime";
  }

  /**
   * A restart or reload waits out Stella's whole turn. An in-place interface swap keeps the page, stores and sockets,
   * so it waits only while an answer is being generated, not through the turn's tool runs, waits and tasks (Dec 7: a
   * draft from another computer waited 3 min on omarchy while Stella worked and the user kept talking to her).
   */
  private async replyArriving(disruptive: boolean): Promise<boolean> {
    const check = disruptive ? this.options.replying : (this.options.answering ?? this.options.replying);
    return (await check?.().catch(() => true)) === true;
  }

  /** How long nobody has touched this computer; where the system can't say, how long nobody has used Stella. */
  private async idleFor(): Promise<{ ms: number; detail: string }> {
    const system = (await this.options.systemIdle?.read().catch(() => null)) ?? null;
    const quiet = system ? null : ((await this.options.userQuietFor?.().catch(() => 0)) ?? null);
    if (quiet !== null || this.stellaUsedAt === null) this.stellaUsedAt = Date.now() - (quiet ?? 0);
    const ms = system ? system.ms : Date.now() - this.stellaUsedAt;
    const since = ms < 10_000 ? "under 10 s" : spokenMs(ms);
    return { ms, detail: `Last input ${system ? `anywhere ${since} ago (${system.source})` : `to Stella ${since} ago`}; waits for ${spokenMs(IDLE_MS)} without any.` };
  }

  /** A restart comes forward, so it waits out a full-screen app, game or presentation, and a call or screen share, however idle. */
  private async restartHeld(): Promise<{ moment: null; waitingOn: string; detail: string } | null> {
    const occupied = await this.options.userOccupied?.read().catch(() => null);
    if (!occupied?.occupied) return null;
    return { moment: null, waitingOn: occupied.why === "call" || occupied.why === "screen-share" ? "call" : "full-screen", detail: occupied.detail };
  }

  private async judgeMoment(what: Disturbs): Promise<MomentJudgement> {
    // Only the runtime's extensions change: nothing on screen moves and nothing running stops, so no moment to wait for.
    if (what === "unseen") {
      return this.busy ? { moment: null, waitingOn: "busy", detail: "Another update action is running." } : { moment: "quiet" };
    }
    const activity = await this.activeHostActivityReason();
    if (activity) return { moment: null, waitingOn: "activity", detail: activity };
    // A reply on its way, from the message sent until it has all arrived (her tool steps included), holds anything that
    // replaces the runtime under it; an interface swap only waits out text being written.
    if (await this.replyArriving(what === "restart" || what === "runtime")) {
      return { moment: null, waitingOn: "reply", detail: "A reply is arriving." };
    }
    if (waitsForIdle(what)) {
      const idle = await this.idleFor();
      if (idle.ms < IDLE_MS) return { moment: null, waitingOn: "in-use", detail: idle.detail };
      return (what === "restart" ? await this.restartHeld() : null) ?? { moment: "idle", detail: idle.detail };
    }
    if (this.busy) return { moment: null, waitingOn: "busy", detail: "Another update action is running." };
    const quiet = await this.chatQuiet();
    return quiet === null ? { moment: "quiet" } : { moment: null, waitingOn: "typing", detail: quiet };
  }

  /**
   * Rahul's one wait for everything short of a relaunch (#156262): the chat has been quiet for 5 s. Nothing sent or
   * received in Stella's chat, no reply arriving (checked before this) and no typing or other input to Stella's window.
   * Text left in the composer doesn't hold it: it comes through the swap. Null when quiet, else what isn't.
   */
  private async chatQuiet(): Promise<string | null> {
    const chat = this.options.chatQuietFor?.() ?? Infinity;
    if (chat < CHAT_QUIET_MS) return `A message came or went in the chat ${Math.round(chat)} ms ago.`;
    const input = (await this.options.userQuietFor?.().catch(() => 0)) ?? Infinity;
    return input < CHAT_QUIET_MS ? `Input to Stella ${Math.round(input)} ms ago.` : null;
  }

  private async quietMoment(key: string, impact: Disturbs, what: string): Promise<Moment | null> {
    const judged = await this.judgeMoment(impact);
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
    return this.waitForMoment(key, what, impact, judged);
  }

  private waitForMoment(key: string, what: string, impact: Disturbs, judged: Extract<MomentJudgement, { moment: null }>) {
    const now = Date.now();
    const was = this.waits.get(what);
    // A long reply must not leave a runtime swap on the admission backoff (up to 40 s)
    // after chat goes quiet. Keep the backoff for actual refusals at the worker boundary.
    if (judged.waitingOn === "reply" && impact !== "runtime") this.auto.defer(key);
    else this.auto.wait(key, AUTO_UPDATE_POLL_MS);
    const logged = was?.on === judged.waitingOn && now - was.loggedAt < WAIT_LOG_REPEAT_MS;
    if (this.waits.size > 32 && !was) this.waits.clear();
    this.waits.set(what, { key, idle: waitsForIdle(impact), on: judged.waitingOn, since: was?.since ?? now, loggedAt: logged ? was.loggedAt : now });
    this.publish(this.state);
    if (logged) return null;
    this.options.log("app-source.update-waiting", {
      what,
      restart: impact === "restart",
      waitingOn: judged.waitingOn,
      detail: judged.detail,
      ...(was ? { waitingMs: now - was.since } : {}),
    });
    return null;
  }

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

  private async takeUpstream(
    cwd: string,
    version: string,
    options: { wanted?: VersionWanted; saved?: boolean; approved?: TakeSource["approved"]; localApproval?: string | null } = {},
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
      localApproval: options.localApproval,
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
      offer = { tip, real: false, catchUp: true };
    } else if (
      fork &&
      !(await this.bringsChange(cwd, head, tip, upstreamTip || null)) &&
      (await this.bringsOnlyPublished(cwd, head, tip, upstreamTip, merged))
    ) {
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
    const baseline =
      ref === UPSTREAM_REF
        ? tip
        : (await gitRaw(cwd, ["merge-base", tip, upstream || fled])).stdout.trim();
    if (!baseline || (await this.isAncestorCached(cwd, baseline, head))) return false;
    return await this.isAncestorCached(cwd, baseline, fled);
  }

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
    if ((await this.mergedTree(cwd, head, tip)) !== tree) return true;
    const to = ahead
      ? tip
      : await git(
          cwd,
          ["commit-tree", tree, "-p", head, "-p", tip, "-m", CATCH_UP_SUBJECT],
          { env: await this.identityEnv(cwd) },
        );
    await this.moveHead(cwd, head, to);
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
      this.skipped = new Set(
        Array.isArray(saved)
          ? saved.filter((key): key is string => typeof key === "string" && SKIP_KEY.test(key))
          : [],
      );
    }
    return this.skipped;
  }

  async skip(key: string): Promise<AppSourceActionResult> {
    if (!this.options.installed) {
      return { ok: false, error: checkoutRefusal().message, reason: "unavailable" };
    }
    if (!SKIP_KEY.test(key)) return { ok: false, error: t("desktop.appSource.unknownUpdate") };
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
    this.shareMirror = null;
    this.ancestorCache.clear();
    this.forkWaits = 0;
    this.forkBranch = null;
    this.forkUnrelated = false;
    this.shares.clear();
    this.reported.clear();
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
    if (this.deferredUpstream !== version) this.deferredUpstream = null;
    const plain = this.plainUpdater;
    const check = plain?.check().catch(() => null);
    if (!version || version === this.syncedFor) return;
    void gitRaw(this.options.stellaAppDir, ["rev-parse", "--verify", "--quiet", UPSTREAM_REF])
      .then(async (result) => {
        if (this.disposed || this.published !== version) return;
        if (result.code === 0 && result.stdout.trim() === version) {
          this.deferredUpstream = null;
          this.syncedFor = version;
          return;
        }
        // The slot syncer fetches the exact release after activation. Don't race it with a branch + notes
        // fetch. A missing/mismatched signed offer, old launcher or custom install keeps the git path.
        if (
          plain &&
          (await plain.usesReleaseSlots()) &&
          (await plain.plain()) &&
          (plain.runningRelease === version || (await check)?.commit === version)
        ) {
          if (this.disposed || this.published !== version) return;
          this.deferredUpstream = version;
          this.options.log("app-source.published-slot", { version });
          return;
        }
        if (this.disposed || this.published !== version) return;
        this.options.log("app-source.published", { version });
        this.wantSync("published");
      })
      .catch(() => {
        if (!this.disposed && this.published === version) this.wantSync("published");
      });
  }

  private onForkPush(pushedAt: number | null) {
    if (pushedAt === null || pushedAt === this.forkPushSeen) return;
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

  /**
   * A git killed mid ref write (Stella quitting for an update restart while it deleted `refs/stella/incoming`)
   * leaves its lock file, and every sync after it fails on that ref for good ("cannot lock ref"), so the install
   * never sees another version. Each sync first removes such locks once they are clearly abandoned.
   */
  private async clearStaleGitLocks(cwd: string) {
    try {
      const { removed, held } = await clearStaleGitLocks(await this.commonDir(cwd));
      for (const lock of removed) this.options.log("app-source.stale-git-lock-removed", lock);
      for (const lock of held) this.options.log("app-source.stale-git-lock-held", lock);
    } catch (error) {
      this.options.log("app-source.stale-git-lock-check-failed", { message: errorMessage(error) });
    }
  }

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
    let forkFailed = false;
    try {
      // From a release slot the checkout may still be being made or moved by the source syncer: git here waits for it.
      if (this.plainUpdater?.runsFromSlot) {
        await this.plainUpdater.syncedSource();
        await this.ensureCheckoutReady();
      }
      await this.clearStaleGitLocks(cwd);
      const drafting = (await this.listWorktreesFast(cwd)).some((tree) => tree.branch?.startsWith(DRAFT_REF_PREFIX));
      this.pushHeldForDraft = drafting;
      this.syncWanted = false;
      this.upstreamSyncWanted = false;
      this.options.log("app-source.sync", { reason });
      this.forkUnrelated = false;
      const releaseAlreadyCurrent =
        !upstreamOverdue &&
        reason !== "stale" &&
        reason !== "retry" &&
        reason !== "account" &&
        target !== null &&
        (target === this.syncedFor || target === this.deferredUpstream || target === this.plainUpdater?.runningRelease) &&
        (await this.localUpstreamMatches(cwd, target));
      // A notice can arrive during the launch delay. Keep following the checkout's current release in
      // that case, without marking the new release synced or suppressing account/fork work.
      const launchOnPrevious =
        reason === "launch" &&
        !upstreamOverdue &&
        !releaseAlreadyCurrent &&
        target !== null &&
        target === this.deferredUpstream &&
        (await this.localUpstreamMatches(cwd, await git(cwd, ["rev-parse", "HEAD"])).catch(() => false));
      if (releaseAlreadyCurrent || launchOnPrevious) {
        this.upstreamTracked = true;
        upstreamConfirmedLocal = releaseAlreadyCurrent;
        if (!this.options.hasConnectedAccount()) {
          this.knownOwner = null;
          outcome = "done";
          return;
        }
      }
      const skipUpstreamFetch =
        !upstreamOverdue &&
        (releaseAlreadyCurrent ||
          launchOnPrevious ||
          (!upstreamRequested &&
            this.upstreamTracked &&
            (!target || target === this.syncedFor || target === this.deferredUpstream)));
      const access = await this.sourceAccess();
      if (!access) {
        outcome = "done";
        return;
      }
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
        if (!fork) fork = await this.shareAccess(cwd, false);
        if (!fork && !drafting && (await this.hasOwnChanges(cwd))) {
          try {
            fork = await this.forkAccess(1);
          } catch (error) {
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
        // A share whose parts build on a release upstream has since withdrawn is rewritten from here (this computer read it).
        if (fork.share) {
          await fork.share.heal(accountDeviceName()).catch((error: unknown) =>
            this.options.log("app-source.share-heal-failed", { message: errorMessage(error) }),
          );
        }
        if (!fork.share) await this.copyForkToShare(cwd, fork);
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
          if (target === this.deferredUpstream) this.deferredUpstream = null;
        }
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
          steadyNow() + spreadRetry(Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_MS * 2 ** this.syncFailures));
        this.syncFailures += 1;
      }
      void this.refresh();
      if (this.syncWanted) this.wantSync(this.syncReason);
    }
  }

  private async syncWithFork(cwd: string, fork: ForkAccess, push: boolean) {
    const ref = `${FORK_REF_PREFIX}${fork.branch}`;
    if (fork.share) {
      await fork.share.sync();
      // An empty share starts at this computer's upstream version, as a new fork starts at upstream.
      const tip = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", UPSTREAM_REF])).stdout.trim();
      if (tip) await fork.share.seed(fork.branch, tip);
    }
    // Which change tags the other side holds is recorded for one copy, the share or the fork. When the account moves
    // between them (and once on the first sync that keeps this), it is taken afresh from the copy now in use and only
    // replaced once that fetch has succeeded; kept as it was, a tag only the old copy had looks sent and never reaches
    // the new one, so the other computers get the change without its name.
    const from = fork.share ? "share" : "fork";
    const moved = (await gitRaw(cwd, ["config", "--get", FORK_CHANGES_FROM_KEY])).stdout.trim() !== from;
    if (moved) await this.dropRefs(cwd, FORK_CHANGES_FRESH_PREFIX);
    await this.fetchArtifacts(
      cwd,
      fork,
      [
        `+refs/heads/${fork.branch}:${INCOMING_REF}`,
        PROOF_FETCH,
        `+${CHANGE_TAG_PREFIX}*:${moved ? FORK_CHANGES_FRESH_PREFIX : FORK_CHANGES_PREFIX}*`,
      ],
      "fork",
      FORK_NEGOTIATION_TIPS,
    );
    if (moved) await this.renewForkChanges(cwd, from);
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

  /** The release namespace, in the supervisor's order: the launcher's environment, the install's app-release-state,
   *  then the checkout's stella-upstream remote (or the upstream it last fetched). */
  private async releaseNamespace(cwd: string): Promise<string | null> {
    const fromEnv = process.env.STELLA_APP_RELEASE_NAMESPACE?.trim() || process.env.STELLA_LAUNCHER_APP_NAMESPACE?.trim();
    if (fromEnv) return fromEnv;
    const recorded = await this.recordedNamespace(await this.commonDir(cwd).catch(() => this.releaseStateHome()));
    if (recorded) return recorded;
    const configured = (await gitRaw(cwd, ["config", "--get", "remote.stella-upstream.url"])).stdout.trim();
    return appSourceNamespaceOf(configured || this.upstreamRemoteUrl || "");
  }

  /** Where app-release-state is with no checkout to ask (releaseStateFile prefers the launcher's data dir anyway). */
  private releaseStateHome() {
    return this.options.installLayout?.installRoot ?? path.join(this.options.stellaAppDir, ".git");
  }

  /** The namespace the install's app-release-state names for the followed branch (or the only one it names), or null. */
  private async recordedNamespace(commonDir: string): Promise<string | null> {
    const state = await readReleaseState(releaseStateFile(commonDir)).catch(() => null);
    if (state?.kind !== "ok") return null;
    const named = [...new Set(state.lines.map((line) => line.namespace))];
    return state.lines.find((line) => line.branch === this.followedBranch)?.namespace ?? (named.length === 1 ? named[0]! : null);
  }

  /**
   * A test copy whose launcher took its release from another namespace than the one this Stella's backend offers (a
   * rehearsal line's install) keeps its upstream in the namespace app-release-state records, as the launcher does, so
   * the checkout's remote, its fetches and the release verdicts all name the same namespace. Published installs
   * never get here (their backend and their launcher name the same namespace).
   */
  private async inRecordedNamespace(upstream: AppSourceRemote): Promise<AppSourceRemote> {
    const recorded = await this.recordedNamespace(this.releaseStateHome());
    const offered = appSourceNamespaceOf(upstream.remote);
    const at = offered ? upstream.remote.lastIndexOf(`/${offered}/`) : -1;
    if (!recorded || !offered || recorded === offered || at < 0) return upstream;
    this.options.log("app-source.upstream-namespace-recorded", { offered, recorded });
    return { ...upstream, remote: `${upstream.remote.slice(0, at)}/${recorded}/${upstream.remote.slice(at + offered.length + 2)}` };
  }

  private async judgeRelease(cwd: string, commit: string, context: string): Promise<ReleaseVerdict> {
    const branch = this.followedBranch;
    const namespace = await this.releaseNamespace(cwd);
    const verdict = await this.releaseJudge.judge({
      cwd,
      stateFile: releaseStateFile(await this.commonDir(cwd)),
      namespace,
      commit,
      branch,
    });
    const facts = { version: commit.slice(0, 12), branch, namespace, context };
    if (context === "offer" || context === "prepare") {
      const key = verdict.ok ? "" : `${context}:${commit}:${verdict.why}`;
      if (!key || this.releaseLogged.has(key)) return verdict;
      if (this.releaseLogged.size >= 64) this.releaseLogged.clear();
      this.releaseLogged.add(key);
    }
    if (!verdict.ok) {
      this.options.log("app-source.release-signature-refused", { ...facts, why: verdict.why, detail: verdict.detail });
    } else if (verdict.signed) {
      this.options.log("app-source.release-signature-verified", { ...facts, keyId: verdict.keyId, issuedAt: verdict.issuedAt });
    } else if (verdict.why === "before-ratchet") {
      this.options.log("app-source.release-signature-absent", facts);
    }
    return verdict;
  }

  /** An account tip is not trusted as a release. Only the running, launcher-accepted HEAD and
   * a separately signed release can be parents of a locally rebuilt candidate. No network here. */
  private async verifiedForkParents(head: string, tip: string) {
    const root = this.plainUpdater?.installRoot;
    const cwd = this.options.stellaAppDir;
    if (!root || !this.forkBranch || this.plainUpdater?.runsFromSlot || !isLauncherPresent() || !this.options.beforeAction) return null;
    if (this.launchedHead !== head || this.linkedCheckout !== false || process.env.STELLA_DRAFT_COPY === "1") return null;
    const [slots, refs, parents, refused, localBranch] = await Promise.all([
      readReleaseSlots(root),
      git(cwd, ["rev-parse", "HEAD", `${FORK_REF_PREFIX}${this.forkBranch}`, UPSTREAM_REF]),
      git(cwd, ["--no-replace-objects", "rev-list", "--parents", "-1", tip]),
      git(cwd, ["for-each-ref", "--format=%(objectname)", REFUSED_RELEASE_PREFIX, "refs/replace/"]),
      git(cwd, ["symbolic-ref", "--quiet", "HEAD"]),
      this.options.beforeAction(cwd),
    ]);
    if (!localBranch.startsWith("refs/heads/") || localBranch.startsWith("refs/heads/draft/")) return null;
    if (refused || slots.kind !== "ok" || slots.state.pendingHost || slots.state.mode !== "custom" ||
      slots.state.active !== head || slots.state.knownGood !== head || slots.state.knownGoodPath !== "app") return null;
    const [running, incoming, upstream] = refs.split("\n");
    const [merge, base, release, extra] = parents.split(" ");
    if (running !== head || incoming !== tip || merge !== tip || base !== head || extra || !release || !upstream) return null;
    const [verdict, gate, advances] = await Promise.all([
      this.judgeRelease(cwd, release, "prepare"),
      this.releaseGate(cwd, head, release, "prepare"),
      this.isAncestorOf(cwd, upstream, release),
    ]);
    if (!verdict.ok || !verdict.signed || !gate.ok || !advances) return null;
    const { keyId, issuedAt, namespace, branch } = verdict;
    return { release, upstream, raise: { keyId, issuedAt, namespace, branch, version: release } };
  }

  private async refusedReleaseTips(cwd: string): Promise<string[]> {
    const listed = await gitRaw(cwd, ["for-each-ref", "--format=%(objectname)", REFUSED_RELEASE_PREFIX]);
    return listed.code === 0 ? listed.stdout.split("\n").filter(Boolean) : [];
  }

  private async isAncestorOf(cwd: string, ancestor: string, of: string): Promise<boolean> {
    return (await gitRaw(cwd, ["merge-base", "--is-ancestor", ancestor, of])).code === 0;
  }

  /** Every merge base of a and b (none when they share no history). */
  private async mergeBasesOf(cwd: string, a: string, b: string): Promise<string[]> {
    const found = await gitRaw(cwd, ["merge-base", "--all", a, b]);
    return found.code === 0 ? found.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  }

  /**
   * Whether moving from <from> to <to> takes upstream code this install hasn't verified. The upstream
   * part of <to> is its exact base on the followed upstream branch (the newest upstream version it
   * contains); it needs a verdict when it differs from <from>'s. Commits that aren't upstream history
   * (personal changes, drafts, other computers' results) are not publisher-signed. Content of an
   * upstream tip this install refused is refused wherever it arrives.
   */
  private async releaseGate(cwd: string, from: string, to: string, context: string): Promise<ReleaseGate> {
    if (this.releaseKeys.keys.length === 0) {
      const state = await readReleaseState(releaseStateFile(await this.commonDir(cwd)));
      if (!releaseEngaged(state)) return { ok: true, raise: null };
    }
    for (const refused of await this.refusedReleaseTips(cwd)) {
      for (const shared of await this.mergeBasesOf(cwd, to, refused)) {
        if ((await this.isAncestorOf(cwd, shared, from)) || (await this.isAncestorOf(cwd, shared, UPSTREAM_REF))) continue;
        // Refused for the reason it was refused at fetch (an older release is a rollback, not unsigned).
        const verdict = await this.judgeRelease(cwd, refused, context);
        return {
          ok: false,
          why: verdict.ok ? "unsigned" : verdict.why,
          detail: `it carries the refused upstream version ${refused.slice(0, 12)}`,
          version: refused,
        };
      }
    }
    // Every merge base, not one: history with several can carry upstream code one of them doesn't stand for.
    const bases = await this.mergeBasesOf(cwd, to, UPSTREAM_REF);
    if (bases.length === 0) return { ok: true, raise: null };
    const fromBases = await this.mergeBasesOf(cwd, from, UPSTREAM_REF);
    if (bases.length === fromBases.length && bases.every((base) => fromBases.includes(base))) return { ok: true, raise: null };
    // A draft made on an older version (even one from before the release ratchet) brings no upstream code this
    // install doesn't already run: every upstream commit in it is already in <from>, and what goes in is its merge
    // onto <from>, which keeps <from>'s verified base. So only bases <from> lacks are judged, and every base of a
    // move back to an older version.
    const backward = await this.isAncestorOf(cwd, to, from);
    const judged: string[] = [];
    for (const base of bases) if (backward || !(await this.isAncestorOf(cwd, base, from))) judged.push(base);
    let raise: Extract<ReleaseGate, { ok: true }>["raise"] = null;
    for (const base of judged) {
      const verdict = await this.judgeRelease(cwd, base, context);
      if (!verdict.ok) return { ok: false, why: verdict.why, detail: verdict.detail, version: base };
      if (verdict.signed && (!raise || verdict.issuedAt > raise.issuedAt)) {
        raise = { keyId: verdict.keyId, issuedAt: verdict.issuedAt, version: base, namespace: verdict.namespace, branch: verdict.branch };
      }
    }
    return { ok: true, raise };
  }

  /**
   * The verified release a version job moves to when this install is clean, for preparing it from that release's
   * signed app bundle (update-prepare.ts): HEAD is published upstream history (no personal commits on it), the move is a
   * fast-forward to exactly the followed upstream tip, and that tip's own source note verified (a signed release, not
   * a before-ratchet or unsigned one). Anything else, a fork's or another computer's merge, a draft or a version with
   * personal commits under it, is prepared locally as before. Drafts are branches beside HEAD, not part of it, so they
   * don't make the install personal here: the version they would be rebased onto is the same either way.
   */
  private async cleanRelease(
    cwd: string,
    head: string,
    job: Pick<PrepareJob, "tip" | "ref">,
    gate: ReleaseGate,
  ): Promise<VerifiedRelease | undefined> {
    const raise = gate.ok ? gate.raise : null;
    if (!raise || raise.version !== job.tip || job.ref !== UPSTREAM_REF || head === job.tip) return undefined;
    const upstream = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${UPSTREAM_REF}^{commit}`])).stdout.trim();
    if (upstream !== job.tip || !(await this.isAncestorOf(cwd, head, job.tip))) return undefined;
    return { namespace: raise.namespace, branch: raise.branch, issuedAt: raise.issuedAt, keyId: raise.keyId };
  }

  private refuseRelease(to: string, gate: Extract<ReleaseGate, { ok: false }>, context: string): never {
    this.options.log("app-source.release-signature-take-refused", {
      to: to.slice(0, 12),
      version: gate.version.slice(0, 12),
      why: gate.why,
      detail: gate.detail,
      context,
    });
    this.releaseRefused = { version: gate.version, why: gate.why };
    const kind = releaseRefusalKind(gate.why);
    throw new PlainFailure(kind, RELEASE_REFUSED_SENTENCE[kind]);
  }

  private async assertReleaseGate(cwd: string, from: string, to: string, context: string) {
    const gate = await this.releaseGate(cwd, from, to, context);
    if (!gate.ok) this.refuseRelease(to, gate, context);
    return gate;
  }

  private async recordRelease(cwd: string, to: string, gate: Extract<ReleaseGate, { ok: true }>) {
    if (!gate.raise) return;
    // The namespace and branch the release was verified for, not whatever the remote or followed branch is now.
    const { keyId, issuedAt, version, namespace, branch } = gate.raise;
    try {
      const { engagedNow } = await raiseReleaseFloor(releaseStateFile(await this.commonDir(cwd)), namespace, branch, keyId, issuedAt);
      this.options.log("app-source.release-signature-recorded", {
        version: version.slice(0, 12),
        namespace,
        branch,
        keyId,
        issuedAt,
        ...(engagedNow ? { ratchet: "engaged" } : {}),
      });
    } catch (error) {
      const why: ReleaseRefusal = error instanceof ReleaseFloorError ? "rollback" : "unwritable";
      this.refuseRelease(to, { ok: false, why, detail: errorMessage(error), version }, "apply");
    }
  }

  private async fetchUpstream(cwd: string, upstream: AppSourceRemote) {
    this.upstreamRemoteUrl = upstream.remote;
    const notes = this.releaseKeys.keys.length > 0;
    const fetchBranch = (branch: UpstreamBranch) =>
      this.fetchArtifacts(
        cwd,
        upstream,
        [`+refs/heads/${branch}:${INCOMING_REF}`, ...(notes ? [RELEASE_NOTES_FETCH] : [])],
        "upstream",
        // Only history the upstream has: its tracked tip, tips this install refused, and the release notes.
        [UPSTREAM_REF_PREFIX, REFUSED_RELEASE_PREFIX, ...(notes ? [RELEASE_NOTES_REFS] : [])],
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
    const incoming = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${INCOMING_REF}^{commit}`])).stdout.trim();
    if (incoming) {
      const verdict = await this.judgeRelease(cwd, incoming, "fetch");
      if (!verdict.ok) {
        await gitRaw(cwd, ["update-ref", `${REFUSED_RELEASE_PREFIX}${incoming}`, incoming]).catch(() => undefined);
        await gitRaw(cwd, ["update-ref", "-d", INCOMING_REF]).catch(() => undefined);
        this.releaseRefused = { version: incoming, why: verdict.why };
        return;
      }
      this.releaseRefused = null;
    }
    if (!(await this.adoptFetched(cwd, UPSTREAM_REF))) {
      this.upstreamTracked = false;
      this.options.log("app-source.upstream-unrelated", {});
      return;
    }
    this.upstreamTracked = true;
    for (const refused of await this.refusedReleaseTips(cwd)) {
      if (await this.isAncestorOf(cwd, refused, UPSTREAM_REF)) {
        await gitRaw(cwd, ["update-ref", "-d", `${REFUSED_RELEASE_PREFIX}${refused}`]).catch(() => undefined);
      }
    }
  }

  /**
   * Fetches from Stella's Artifacts git (the upstream or a fork) into this checkout. Negotiation offers only commits
   * the remote can have (refs under `tipPatterns` that exist here). With every local ref, git's first round of haves
   * is this install's newest commits (personal changes, drafts, other computers' change tags), none of them on the
   * remote; Artifacts' v2 negotiation then answers "ready" on the first common commit it sees, even an unrelated
   * release-notes commit, and sends the whole history: on a copy of Rahul's Mac install at #102, 178 MB in 145 s for
   * #103, and on his install itself an HTTP 500 "expected 'acknowledgments'" after ~62 s, seven times running. With
   * the remote's own refs as tips the first round acknowledges the version installed and the pack is only what's new
   * (2 MB, 3.8 s). A v2 fetch the server still fails (serverSideFetchFailure) is tried once more on protocol v1, whose
   * negotiation got through every time it was tried in #103; v1 ignores negotiation tips. Throws git's error.
   */
  private async fetchArtifacts(
    cwd: string,
    remote: { remote: string; token: string },
    refspecs: string[],
    what: "upstream" | "fork" | "update-result",
    tipPatterns: readonly string[],
  ): Promise<void> {
    const listed = await gitRaw(cwd, ["for-each-ref", "--format=%(refname)", ...tipPatterns]);
    const tips = listed.code === 0 ? listed.stdout.split("\n").filter(Boolean) : [];
    const fetchArgs = (negotiationTips: string[]) => [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      ...negotiationTips.map((tip) => `--negotiation-tip=${tip}`),
      remote.remote,
      ...refspecs,
    ];
    const started = steadyNow();
    const v2 = await gitRaw(cwd, fetchArgs(tips), { env: fetchEnv(remote.token), timeoutMs: 5 * 60_000 });
    if (v2.code === 0) return;
    const v2Failure = gitFailureText(v2, "fetch");
    if (!serverSideFetchFailure(v2Failure) || this.disposed) throw new Error(v2Failure);
    this.options.log("app-source.fetch-protocol-v1", {
      what,
      ms: Math.round(steadyNow() - started),
      message: v2Failure.slice(-300),
    });
    const retried = steadyNow();
    const v1 = await gitRaw(cwd, fetchArgs([]), { env: remoteEnv(remote.token, "1"), timeoutMs: 5 * 60_000 });
    if (v1.code !== 0) {
      throw new Error(`${gitFailureText(v1, "fetch")}\n(protocol v2 failed first: ${v2Failure.slice(-300)})`);
    }
    this.options.log("app-source.fetched-protocol-v1", { what, ms: Math.round(steadyNow() - retried) });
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

  private owePush(event: string, error: unknown) {
    this.options.log(event, { message: errorMessage(error) });
    this.pushOwed = true;
    if (this.disposed) return;
    const wait = Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_MS * 2 ** this.pushFailures);
    this.pushFailures += 1;
    this.syncNotBefore = Math.max(this.syncNotBefore, steadyNow() + wait);
    this.wantSync("push-retry");
  }

  private pushLanded() {
    if (this.pushOwed) this.options.log("app-source.fork-push-landed", { tries: this.pushFailures });
    this.pushOwed = false;
    this.pushFailures = 0;
  }

  private async changeProof(commit: string, localResolution = false) {
    const sign = this.options.signAppChange;
    if (!sign) return [];
    return proofRefspec(this.options.stellaAppDir, commit, sign, localResolution).catch(() => []);
  }

  /**
   * Whether it changed the fork. Just after a push the fork can still answer a fetch with what it held before, so the
   * same push is made again; announced as new, it had two computers answering each other until the server refused more.
   */
  private async pushForkCommit(cwd: string, fork: ForkAccess, commit: string, lease?: string): Promise<boolean> {
    try {
      const said = await git(
        cwd,
        [
          "push",
          "--porcelain",
          ...(lease ? [`--force-with-lease=refs/heads/${fork.branch}:${lease}`] : []),
          fork.remote,
          `${commit}:refs/heads/${fork.branch}`,
          ...await this.changeProof(commit),
        ],
        { env: pushEnv(fork.token), timeoutMs: 5 * 60_000 },
      );
      if (fork.share) await fork.share.publish(accountDeviceName());
      return changedByPush(said);
    } catch (error) {
      this.pushOwed = true;
      throw error;
    }
  }

  private async pushIfAhead(cwd: string, fork: ForkAccess) {
    const ref = `${FORK_REF_PREFIX}${fork.branch}`;
    const head = await this.acceptedHead(cwd);
    if (!head) {
      this.options.log("app-source.fork-push-held", { reason: "applying" });
      return;
    }
    const forkTip = await git(cwd, ["rev-parse", "--verify", ref]);
    // A push that failed here may still have reached the fork: nobody was told of it.
    const owed = this.pushOwed;
    let pushed = false;
    if (forkTip === head || (await isAncestor(cwd, head, forkTip))) {
      this.notShared = null;
      this.pushLanded();
      if (forkTip === head) this.forkCurrent(cwd);
    } else if (!(await isAncestor(cwd, forkTip, head))) {
      if (await this.onlyPublished(cwd, forkTip)) {
        this.notShared = null;
        pushed = (await this.pushForkCommit(cwd, fork, head, forkTip)) || owed;
        await git(cwd, ["update-ref", ref, head]);
        this.pushLanded();
        this.forkCurrent(cwd);
      } else {
        this.shareLater(cwd, fork);
      }
    } else {
      this.notShared = null;
      pushed = (await this.pushForkCommit(cwd, fork, head)) || owed;
      await git(cwd, ["update-ref", ref, head]);
      this.pushLanded();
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
    const [head, forkTip] = await Promise.all([
      this.acceptedHead(cwd),
      git(cwd, ["rev-parse", "--verify", ref]),
    ]);
    if (!head) return;
    if (forkTip === head || (await isAncestor(cwd, head, forkTip))) {
      this.pushLanded();
      return;
    }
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

  /**
   * Which of two tags for the same change (same name: the task that made it) is the one to keep. A task that goes on
   * changing Stella on another computer tags its newer commit with the same name, so the later revision wins: the one
   * whose commit comes after the other's, or, when neither does, the later tag (then the larger id) so every computer
   * picks the same one. Before this, each computer put its own revision back over the other's on every sync and told
   * the other, which did the same, until the server refused more pushes.
   */
  private async laterRevision(
    cwd: string,
    ours: { object: string; commit: string },
    theirs: { object: string; commit: string },
  ): Promise<"ours" | "theirs"> {
    if (ours.commit === theirs.commit) return "ours";
    if (await isAncestor(cwd, ours.commit, theirs.commit)) return "theirs";
    if (await isAncestor(cwd, theirs.commit, ours.commit)) return "ours";
    const dated = await git(cwd, ["for-each-ref", "--format=%(objectname) %(taggerdate:unix)", CHANGE_TAG_PREFIX, FORK_CHANGES_PREFIX]);
    const when = new Map(dated.split("\n").map((line) => line.split(" ") as [string, string]));
    const a = Number(when.get(ours.object) ?? 0);
    const b = Number(when.get(theirs.object) ?? 0);
    if (a !== b) return a > b ? "ours" : "theirs";
    return ours.object >= theirs.object ? "ours" : "theirs";
  }

  private async refsUnder(cwd: string, prefix: string) {
    const listed = await git(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)", prefix]);
    return new Map(
      listed.split("\n").filter(Boolean).map((line) => {
        const [name = "", object = ""] = line.split("\0");
        return [name.slice(prefix.length), object] as const;
      }),
    );
  }

  private async dropRefs(cwd: string, prefix: string) {
    const refs = await this.refsUnder(cwd, prefix);
    if (refs.size === 0) return;
    const lines = [...refs].map(([key, object]) => `delete ${prefix}${key} ${object}`);
    await git(cwd, ["update-ref", "--stdin"], { input: `${lines.join("\n")}\n` });
  }

  /** Makes the record of the other side's change tags exactly what was just fetched from the copy now in use. */
  private async renewForkChanges(cwd: string, from: "share" | "fork") {
    const [old, fresh] = await Promise.all([
      this.refsUnder(cwd, FORK_CHANGES_PREFIX),
      this.refsUnder(cwd, FORK_CHANGES_FRESH_PREFIX),
    ]);
    const lines: string[] = [];
    let dropped = 0;
    for (const [key, object] of old) {
      if (fresh.has(key)) continue;
      lines.push(`delete ${FORK_CHANGES_PREFIX}${key} ${object}`);
      dropped += 1;
    }
    for (const [key, object] of fresh) {
      if (old.get(key) !== object) lines.push(`update ${FORK_CHANGES_PREFIX}${key} ${object}`);
      lines.push(`delete ${FORK_CHANGES_FRESH_PREFIX}${key} ${object}`);
    }
    if (lines.length > 0) await git(cwd, ["update-ref", "--stdin"], { input: `${lines.join("\n")}\n` });
    await git(cwd, ["config", FORK_CHANGES_FROM_KEY, from]);
    this.options.log("app-source.fork-changes-renewed", { from, held: fresh.size, dropped });
  }

  private async pushChangeTags(
    cwd: string,
    fork: ForkAccess,
    forkRef: string,
  ): Promise<boolean> {
    const format = "--format=%(refname)%00%(objectname)%00%(*objectname)";
    const own = await git(cwd, ["for-each-ref", `--merged=${forkRef}`, format, CHANGE_TAG_PREFIX]);
    if (!own) return false;
    const named = (line: string, prefix: string) => {
      const [name = "", object = "", peeled = ""] = line.split("\0");
      return { name, object, commit: peeled || object, key: name.slice(prefix.length) };
    };
    const pushed = await git(cwd, ["for-each-ref", format, FORK_CHANGES_PREFIX]);
    const onFork = new Map(
      pushed.split("\n").filter(Boolean).map((line) => {
        const tag = named(line, FORK_CHANGES_PREFIX);
        return [tag.key, tag] as const;
      }),
    );
    const sent = await git(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)", CHANGE_PUSHED_PREFIX]);
    const pushedBefore = new Map(
      sent.split("\n").filter(Boolean).map((line) => {
        const [name = "", object = ""] = line.split("\0");
        return [name.slice(CHANGE_PUSHED_PREFIX.length), object] as const;
      }),
    );
    const tags: [string, string][] = [];
    for (const tag of own.split("\n").filter(Boolean).map((line) => named(line, CHANGE_TAG_PREFIX))) {
      const there = onFork.get(tag.key);
      if (there?.commit === tag.commit) continue;
      if (!there || (await this.laterRevision(cwd, tag, there)) === "ours") {
        // A computer still on an older version puts its earlier revision back over ours on every sync; pushing ours
        // again each time is the loop. This revision goes out once; a newer one goes out again.
        if (there && pushedBefore.get(tag.key) === tag.object) continue;
        tags.push([tag.name, tag.object]);
        continue;
      }
      // The fork holds a later revision of this change: take it once this computer has its commit, never push ours.
      if (!(await isAncestor(cwd, there.commit, "HEAD"))) continue;
      // When it builds on ours, the change is both revisions: undo takes it back to where ours began.
      if (await isAncestor(cwd, tag.commit, there.commit)) {
        const start =
          (await this.baseOf(cwd, tag.commit)) ??
          (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${tag.commit}^1^{commit}`])).stdout.trim();
        if (start) await this.writeChangeBase(cwd, there.commit, start);
      }
      await git(cwd, ["update-ref", tag.name, there.object, tag.object]);
      this.options.log("app-source.change-tag-adopted", { change: tag.key.slice(0, 24) });
    }
    if (tags.length === 0) return false;
    const said = await git(
      cwd,
      ["push", "--porcelain", fork.remote, ...tags.map(([name]) => `+${name}:${name}`)],
      { env: pushEnv(fork.token), timeoutMs: 5 * 60_000 },
    );
    if (fork.share) await fork.share.publish(accountDeviceName());
    for (const [name, object] of tags) {
      const key = name.slice(CHANGE_TAG_PREFIX.length);
      await git(cwd, ["update-ref", `${FORK_CHANGES_PREFIX}${key}`, object]);
      await git(cwd, ["update-ref", `${CHANGE_PUSHED_PREFIX}${key}`, object]);
    }
    return changedByPush(said);
  }
  private async hasOwnChanges(cwd: string) {
    if (!this.upstreamTracked) return false;
    const ahead = await gitRaw(cwd, ["rev-list", "--count", "--max-count=1", `${UPSTREAM_REF}..HEAD`]);
    return ahead.code === 0 && Number(ahead.stdout.trim()) > 0;
  }

  private async onlyPublished(cwd: string, commit: string) {
    return this.upstreamTracked && (await isAncestor(cwd, commit, UPSTREAM_REF));
  }

  /**
   * The account's share as a fork remote, on a server that keeps shares (older ones answer 404 and the account gets an
   * Artifacts fork as before). With `ownChanges` false it is offered only once the share holds something, so a
   * computer with nothing of its own still takes the others' changes.
   */
  private async shareAccess(cwd: string, ownChanges: boolean): Promise<ForkAccess | null> {
    const baseUrl = this.backendUrl();
    if (!baseUrl || !this.options.hasConnectedAccount()) return null;
    const unsupported = this.shareUnsupported;
    if (unsupported?.baseUrl === baseUrl && steadyNow() - unsupported.at < SHARE_RECHECK_MS) return null;
    const owner = await this.currentOwner().catch(() => null);
    if (!owner) return null;
    if (this.shareMirror?.baseUrl !== baseUrl || this.shareMirror.owner !== owner) {
      this.shareMirror = {
        baseUrl,
        owner,
        mirror: new ShareMirror({
          owner,
          cwd,
          commonDir: await this.commonDir(cwd),
          baseUrl,
          // Nothing reaches the share once the computer is on another account: its token would open that account's share.
          token: async () => ((await this.currentOwner().catch(() => null)) === owner ? this.options.getAuthToken() : null),
          upstream: async () => {
            const access = await this.sourceAccess().catch(() => null);
            return access ? { remote: access.upstream.remote, env: fetchEnv(access.upstream.token), branch: this.followedBranch } : null;
          },
          log: this.options.log,
        }),
      };
    }
    const mirror = this.shareMirror.mirror;
    // Always ask once whether this server keeps shares: an account still on a fork would otherwise copy it to a share
    // that isn't there on every sync.
    if (!ownChanges || this.shareSupported !== baseUrl) {
      try {
        const manifest = await mirror.manifest();
        this.shareSupported = baseUrl;
        this.shareUnsupported = null;
        if (!ownChanges && Object.keys(manifest.refs).length === 0) return null;
      } catch (error) {
        if (!(error instanceof ShareUnsupported)) throw error;
        this.shareUnsupported = { baseUrl, at: steadyNow() };
        this.shareSupported = null;
        return null;
      }
    }
    return { remote: mirror.dir, branch: SHARE_BRANCH, token: "", expiresAt: Number.POSITIVE_INFINITY, share: mirror };
  }

  /**
   * An account that still has an Artifacts fork keeps sharing through it (computers on older versions know only the
   * fork); this keeps its share a copy of the fork as fetched here, so the fork can be retired without losing anything.
   */
  private async copyForkToShare(cwd: string, fork: ForkAccess) {
    try {
      const share = await this.shareAccess(cwd, true);
      if (!share?.share) return;
      const refs: Record<string, string> = {};
      const tip = (await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${FORK_REF_PREFIX}${fork.branch}`])).stdout.trim();
      if (!tip) return;
      refs[`refs/heads/${SHARE_BRANCH}`] = tip;
      const tags = await gitRaw(cwd, ["for-each-ref", "--format=%(refname) %(objectname)", FORK_CHANGES_PREFIX]);
      for (const line of tags.stdout.split("\n")) {
        const [name, sha] = line.split(" ");
        if (name && sha) refs[`${CHANGE_TAG_PREFIX}${name.slice(FORK_CHANGES_PREFIX.length)}`] = sha;
      }
      const proof = await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", `${RECEIVED_PROOFS}${tip}`]);
      if (proof.code === 0) refs[`${CHANGE_PROOFS}${tip}`] = proof.stdout.trim();
      await share.share.copyFork(refs, ["refs/heads/", CHANGE_TAG_PREFIX], accountDeviceName());
    } catch (error) {
      this.options.log("app-source.share-copy-failed", { message: errorMessage(error) });
    }
  }

  private async forkAccess(attempts = ACCESS_ATTEMPTS): Promise<ForkAccess | null> {
    const access = await this.sourceAccess();
    if (!access || access.owner === null) return null;
    if (access.fork) return access.fork;
    const shared = await this.shareAccess(this.options.stellaAppDir, true);
    if (shared) return shared;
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
    if (this.testOverrides) access.upstream = await this.inRecordedNamespace(access.upstream);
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
