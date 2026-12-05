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

export const updateResultObjectTag = (sha: string) => `stella-update-object/${sha}`;

export const UPDATE_PREPARER_STALE_MS = 90 * 60_000;

export type AppSourceForkRemote = AppSourceRemote & { name: string; defaultBranch: string };

export type AppSourceCalls = {
  "appSource.access": {
    args: Record<string, never>;
    result: {
      fork: AppSourceForkRemote;
      upstream: AppSourceRemote;
    };
  };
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
  "appSource.applyUpdate": {
    args: { version: string; deviceId: string; device: string; targets?: null };
    result: { update: AppSourceUpdate };
  };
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

export type AppSourceReleaseTimes = { releases: Record<string, string> };

export const WEB_RENDERER_UPLOAD_PREFIX = "/api/app-source/web-renderer/";
