export type AppSourceRemote = {
  remote: string;
  token: string;
  expiresAt: number;
};

export type AppSourceUpdate = {
  version: string;
  preparer: { deviceId: string; device: string; base: string; at: number } | null;
  result: { sha: string; base: string; deviceId: string; device: string } | null;
  unresolved: string[] | null;
  /** The live Update request for this version (see AppSourceUpdateRequest); desktops before the request log read it. */
  apply: {
    deviceId: string;
    device: string;
    at: number;
  } | null;
  updatedAt: number;
};

/**
 * Update pressed on one computer, delivered to every other computer on the account. The account keeps one live
 * request per version (pressing it again refreshes `at` and who asked) until UPDATE_REQUEST_TTL_MS after `at`; a
 * computer acts on each `version`+`at` once, so one that was offline takes every request still live when it is back.
 */
export type AppSourceUpdateRequest = {
  version: string;
  deviceId: string;
  device: string;
  at: number;
};

export const UPDATE_REQUEST_TTL_MS = 24 * 60 * 60_000;

export const UPDATE_RESULT_TAG_PREFIX = "stella-update/";

export const updateResultTag = (version: string) =>
  `${UPDATE_RESULT_TAG_PREFIX}${version}`;

/**
 * The merged commit itself, under a name only it can have: pushed before the result is recorded, so a recorded result
 * is always there to fetch, whatever happens to the computer that made it before it moves the version's tag.
 */
export const updateResultObjectTag = (sha: string) => `stella-update-object/${sha}`;

export const UPDATE_PREPARER_STALE_MS = 90 * 60_000;

export type AppSourceForkRemote = AppSourceRemote & { name: string; defaultBranch: string };

export type AppSourceCalls = {
  /** The owner's fork (made now if there is none) with a write token, and published Stella with a read token. */
  "appSource.access": {
    args: Record<string, never>;
    result: {
      fork: AppSourceForkRemote;
      upstream: AppSourceRemote;
    };
  };
  /** As appSource.access, but never makes a fork: `fork` is null until a device has changes of its own to push. */
  "appSource.remotes": {
    args: Record<string, never>;
    result: {
      fork: AppSourceForkRemote | null;
      upstream: AppSourceRemote;
    };
  };
  "appSource.webRenderer": {
    args: Record<string, never>;
    result: { path: string } | null;
  };
  "appSource.forkPushed": {
    args: { tip: string };
    result: { pushedAt: number };
  };
  "appSource.claimUpdate": {
    args: { version: string; deviceId: string; device: string; base: string };
    result: { update: AppSourceUpdate };
  };
  "appSource.updatePrepared": {
    args: {
      version: string;
      deviceId: string;
      device: string;
      base: string;
      result: string | null;
      unresolved?: string[];
    };
    result: { update: AppSourceUpdate };
  };
  /** Update was pressed on one computer: every computer on the account takes `version`. */
  "appSource.applyUpdate": {
    /** `targets` is always null (every computer): backends from before one-account-one-Stella require the field. */
    args: { version: string; deviceId: string; device: string; targets?: null };
    result: { update: AppSourceUpdate };
  };
  /** Whether the account's computers take new versions by themselves. */
  "appSource.setAutoUpdate": {
    args: { on: boolean };
    result: { autoUpdate: boolean };
  };
};

export type AppSourceViews = {
  "appSource.fork": {
    args: Record<string, never>;
    result: { tip: string | null; pushedAt: number | null };
  };
  "appSource.update": {
    args: Record<string, never>;
    /**
     * `autoUpdate` is null until someone on the account sets it (on by default). `update` is the most recently
     * touched version, for desktops from before per-version preparation; `updates` holds every version still being
     * prepared and `requests` every live Update request (both missing from older backends).
     */
    result: {
      update: AppSourceUpdate | null;
      autoUpdate: boolean | null;
      updates?: AppSourceUpdate[];
      requests?: AppSourceUpdateRequest[];
    };
  };
};

export const APP_SOURCE_RELEASES_PATH = "/api/app-source/releases";

/**
 * `version` is main's tip (what every older desktop reads); `versions` has each published branch's tip
 * (app-source-channel.ts), from the channel split on.
 */
export type AppSourceReleaseFrame = {
  t: "published";
  version: string | null;
  versions?: { main: string | null; rune?: string | null };
};

/**
 * `GET APP_SOURCE_RELEASES_PATH`: when each release went live, by release number (the published
 * commit's `Stella-Release` trailer), as UTC ISO instants. Recorded by the backend the moment a
 * release's commit became a branch tip, so a release learns its own publish time after it shipped.
 */
export type AppSourceReleaseTimes = { releases: Record<string, string> };

export const WEB_RENDERER_UPLOAD_PREFIX = "/api/app-source/web-renderer/";
