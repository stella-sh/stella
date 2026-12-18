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
 * An account's share: what its computers share of their own changes, kept as git bundles of only the objects upstream
 * doesn't have, instead of an Artifacts fork that copies all of upstream's history. GET answers the manifest, GET
 * `<path>/<gen>-<id>.bundle` a segment, POST `?base=<gen>` writes the next generation (409 when another computer got there
 * first); its body is `{refs, base}` as one line of JSON, a newline, then the segment's bundle (empty when no objects
 * are new), sent with its length; an account keeps at most APP_SOURCE_SHARE_MAX_BYTES in all. An account that already has a fork keeps sharing through it; its computers copy it here as well.
 */
export const APP_SOURCE_SHARE_PATH = "/api/app-source/share";
export const APP_SOURCE_SHARE_MAX_BYTES = 2 * 1024 ** 3;
/** On every answer from the share route: an answer without it (older servers say 401 or 404) means no shares here. */
export const APP_SOURCE_SHARE_SERVED_HEADER = "x-stella-share";
/** `id` is unique per write, so a write that loses the race never touches the winner's segment. */
export type AppSourceShareSegment = {
  gen: number;
  id: string;
  bytes: number;
  /** Upstream tips the writer left out of this part: a reader needs them, and a withdrawn one means the share is repaired. */
  base?: string[];
};
export type AppSourceShareManifest = {
  v: 1;
  gen: number;
  refs: Record<string, string>;
  segments: AppSourceShareSegment[];
  updatedAt: number | null;
};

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
