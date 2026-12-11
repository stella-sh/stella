export const APP_RELAUNCHING_EVENT = "stella:relaunching";

export type AppSourceCommit = {
  sha: string;
  subject: string;
  date: number;
  agentId?: string;
  undone?: boolean;
  kind: "version" | "other-computer" | "change";
};

export type AppSourceConflicts = { files: string[]; why: "allowance" | "unsure" };

export type AppSourceWaiting =
  | {
      kind: "version";
      key: string;
      adding: boolean;
      draft?: string;
      agentId?: string;
      conflicts?: AppSourceConflicts;
      /**
       * Stella is merging this version in by itself (an automatic update whose changes clash with this computer's):
       * nothing is shown for it until the merge is done and it is ready to go in.
       */
      byItself?: true;
    }
  | {
      kind: "draft";
      key: string;
      adding: boolean;
      name: string;
      summary: string;
      sha: string;
      agentId?: string;
      stale: boolean;
      files: number;
      restart: boolean;
      interfaceOnly: boolean;
      problem?: string;
      /** Made for an Undo the user asked for: it goes in only when they press Update, never by itself. */
      userApplies?: boolean;
    };

export type AppSourceDraftOffer = Extract<AppSourceWaiting, { kind: "draft" }>;

export const isUpdateDraft = (name: string) => /^update-[0-9a-f]{12}$/.test(name);

export const isRemoteMergeDraft = (name: string) => /^merge-[0-9a-f]{12}$/.test(name);

/** The draft an Undo task makes when the change can't be taken out mechanically (`undo-<sha12>` of the change). */
export const isUndoDraft = (name: string) => /^undo-[0-9a-f]{12}$/.test(name);

export const isStellaDraft = (name: string) =>
  isUpdateDraft(name) || isRemoteMergeDraft(name);

/**
 * A new version being got ready in the background, before Update is offered. During one step the
 * bar runs from `from` toward `to` (fractions of the whole), slowing as the step outlasts its
 * usual length `expectMs`, so the renderer animates it without a state push per percent.
 */
export type AppSourcePreparing = {
  step: "prepare" | "download";
  from: number;
  to: number;
  since: number;
  started: number;
  expectMs: number;
  /** This preparation merges changes that clash with this computer's. */
  merge?: true;
};

/** How far `preparing` is at `now`, 0–1: inside its step, never reaching the step's end. */
export const preparingProgress = (preparing: AppSourcePreparing, now: number) => {
  const elapsed = Math.max(0, now - preparing.since);
  const share = elapsed / (elapsed + Math.max(1, preparing.expectMs));
  return Math.min(1, Math.max(0, preparing.from + (preparing.to - preparing.from) * share));
};

/**
 * One account is one Stella on every computer. `remote` is the account's own Stella (the fork every computer
 * shares) when it holds changes this computer hasn't taken yet: they come in by themselves, never offered.
 */
export type AppSourceState = {
  remote: { status: "none" | "ahead" | "diverged"; count: number };
  upstream: {
    status: "none" | "ahead" | "diverged";
    count: number;
    subject: string;
  };
  merging?: { from: "upstream" | "remote" | "draft"; draft: string };
  /** The new version is being got ready; Update is offered once it is. */
  preparing?: AppSourcePreparing;
  recent: AppSourceCommit[];
  developerCheckout: boolean;
  notShared?: "conflict" | "build";
  waiting: AppSourceWaiting[];
  /** Drafts dismissed here (only a draft can be skipped: versions and the account's changes reach every computer). */
  skipped: AppSourceWaiting[];
  busy: boolean;
  /** The account's choice (every computer follows it), or this computer's while signed out. */
  autoUpdate: boolean;
  heldForRecording?: boolean;
  heldForReply?: boolean;
  arrived?: {
    sha: string;
    from: string | null;
    /** A change made on another of the account's computers (its subject), rather than a new version. */
    change?: string;
    date: number;
    undone: boolean;
    flip: string;
  };
};

export type AppSourceFailure =
  | "nothing"
  | "unavailable"
  | "not-ready"
  | "in-progress"
  | "gone"
  | "would-not-start"
  | "taken-back"
  | "take-back-incomplete"
  | "unexpected";

export type AppSourceActionResult =
  | {
      ok: true;
      background?: boolean;
    }
  | {
      ok: false;
      error: string;
      reason?: AppSourceFailure;
      detail?: string;
    };
