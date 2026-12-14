import type { AnonymousCountRequest } from "@stella/contracts/telemetry/anonymous-counts";
import type { AnonymousCounts } from "../observability/anonymous-counts.js";
import type { InstallSource } from "../services/install-source.js";
import { osLabel, releaseLabel } from "../observability/release-info.js";
import { subscribe } from "./define.js";
import { pendingInviteChanged, telemetryOptInChanged } from "./events.js";
import { recordInviteSiteEvent } from "../services/invite-events.js";
import type { InviteSiteEvent } from "@stella/contracts/install-source";

export type AnonymousCountsApiOptions = {
  counts: AnonymousCounts;
  installSource: InstallSource;
  getStellaAppDir: () => string | null | undefined;
};

export const createAnonymousCountsApi = (options: AnonymousCountsApiOptions) => ({
  system: {
    pendingSendKeys: () => options.counts.pendingSendKeys(),
    getAnonymousCounts: () => options.counts.status(),
    setAnonymousCountsEnabled: (enabled: boolean) =>
      options.counts.setEnabled(enabled === true),
    recordAnonymousCount: (request: AnonymousCountRequest) =>
      options.counts.record(request),
    getReleaseInfo: async () => ({
      appVersion: await releaseLabel(options.getStellaAppDir()),
      platform: osLabel(),
    }),
    getInstallGuide: () => options.installSource.guide(),
    /** The Messages invite this computer's person hasn't answered yet (from the download or a stella://invite link). */
    getPendingInvite: () => options.installSource.pendingInvite(),
    /** Joined, added, or Not now: the waiting invite goes. */
    clearPendingInvite: (code: string) => options.installSource.clearInvite(String(code ?? "")),
    onPendingInviteChanged: subscribe(pendingInviteChanged),
    recordInviteEvent: (event: InviteSiteEvent, kind: string) => recordInviteSiteEvent(() => options.counts.allowed(), event, String(kind ?? "")),
    getTelemetryOptIn: () => ({ ask: options.counts.askOptIn() }),
    answerTelemetryOptIn: (allow: boolean) => options.counts.optInAnswered(allow === true, () => options.installSource.firstRunPage()),
    onTelemetryOptInChanged: subscribe(telemetryOptInChanged),
  },
});
