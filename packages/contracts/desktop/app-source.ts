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

/**
 * What holds an update back for now. "idle": one that relaunches Stella goes in by itself once nobody has touched the
 * computer for 5 minutes, and this wait is the one time Update is offered for it. One being put in waits for a recording, a reply or other work to end.
 */
export type AppSourceWaitsFor = "recording" | "reply" | "busy" | "idle";

export type AppSourceWaiting =
  | {
      kind: "version";
      key: string;
      adding: boolean;
      draft?: string;
      agentId?: string;
      conflicts?: AppSourceConflicts;
      /** Ready to install automatically at a quiet moment; Update remains available now. */
      autoPending?: true;
      byItself?: true;
      waitsFor?: AppSourceWaitsFor;
    }
  | {
      kind: "draft";
      key: string;
      adding: boolean;
      name: string;
      summary: string;
      sha: string;
      /** When the draft was made (its tip's commit time, ms), so it keeps that time wherever it is shown. */
      date: number;
      agentId?: string;
      stale: boolean;
      files: number;
      restart: boolean;
      interfaceOnly: boolean;
      problem?: string;
      userApplies?: boolean;
      /** Automatic updates will put it in by itself: nothing for the user to do unless that gives up. */
      byItself?: true;
      /** Another ready draft already holds it (built on top of it): that one's Update brings this one too. */
      includedIn?: string;
      /** The task that made it is still running, so it may change yet. */
      taskRunning?: true;
      waitsFor?: AppSourceWaitsFor;
    };

export type AppSourceDraftOffer = Extract<AppSourceWaiting, { kind: "draft" }>;

export const isUpdateDraft = (name: string) => /^update-[0-9a-f]{12}$/.test(name);

export const isRemoteMergeDraft = (name: string) => /^merge-[0-9a-f]{12}$/.test(name);

export const isUndoDraft = (name: string) => /^undo-[0-9a-f]{12}$/.test(name);

export const isStellaDraft = (name: string) =>
  isUpdateDraft(name) || isRemoteMergeDraft(name);

export type AppSourcePreparing = {
  step: "prepare" | "download";
  from: number;
  to: number;
  since: number;
  started: number;
  expectMs: number;
  merge?: true;
};

export const preparingProgress = (preparing: AppSourcePreparing, now: number) => {
  const elapsed = Math.max(0, now - preparing.since);
  const share = elapsed / (elapsed + Math.max(1, preparing.expectMs));
  return Math.min(1, Math.max(0, preparing.from + (preparing.to - preparing.from) * share));
};

export type AppSourceState = {
  remote: { status: "none" | "ahead" | "diverged"; count: number };
  upstream: {
    status: "none" | "ahead" | "diverged";
    count: number;
    subject: string;
  };
  merging?: { from: "upstream" | "remote" | "draft"; draft: string };
  preparing?: AppSourcePreparing;
  recent: AppSourceCommit[];
  developerCheckout: boolean;
  notShared?: "conflict" | "build";
  releaseRefused?: { version: string; why: AppSourceReleaseRefusal };
  waiting: AppSourceWaiting[];
  skipped: AppSourceWaiting[];
  busy: boolean;
  autoUpdate: boolean;
  /** An update that relaunches Stella is in its 5-minute idle wait (one from another computer may have no entry in `waiting`). */
  awaitsIdle?: true;
  /** An account change requires a local click, even after the idle timer. */
  awaitsApproval?: true;
  /** What the update going in right now waits for before it can go on. */
  heldFor?: Exclude<AppSourceWaitsFor, "idle">;
  arrived?: {
    sha: string;
    from: string | null;
    change?: string;
    date: number;
    undone: boolean;
    flip: string;
    /** A change made on this computer. */
    own?: true;
    /** Undone, or put back, by hand: no toast. */
    quiet?: true;
  };
  /** The person's version with the last update in it didn't start, so the launcher started another one. */
  wentBack?: {
    left: string;
    date: number;
    /** The release that runs now, or that their version sits on; its short commit when it has no number. */
    release: string;
    ownChanges: boolean;
  };
};

/**
 * Why an upstream version wasn't installed: it isn't validly signed for this install, it is older than a release this
 * install already took (a rollback), or its signature couldn't be checked here.
 */
export type AppSourceReleaseRefusal = "unsigned" | "older" | "unchecked";

export type AppSourceFailure =
  | "nothing"
  | "unavailable"
  | "not-ready"
  | "in-progress"
  | "gone"
  | "unsigned"
  | "older"
  | "unchecked"
  | "data-newer"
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
