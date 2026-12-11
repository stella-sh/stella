import type { AnonymousCountRequest } from "@stella/contracts/telemetry/anonymous-counts";
import type { AnonymousCounts } from "../observability/anonymous-counts.js";
import type { InstallSource } from "../services/install-source.js";
import { osLabel, releaseLabel } from "../observability/release-info.js";
import { subscribe } from "./define.js";
import { telemetryOptInChanged } from "./events.js";

export type AnonymousCountsApiOptions = {
  counts: AnonymousCounts;
  installSource: InstallSource;
  getStellaAppDir: () => string | null | undefined;
};

export const createAnonymousCountsApi = (options: AnonymousCountsApiOptions) => ({
  system: {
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
    /** Ask now whether optional telemetry may go: only where it needs a yes first, and once it could go. */
    getTelemetryOptIn: () => ({ ask: options.counts.askOptIn() }),
    answerTelemetryOptIn: (allow: boolean) => options.counts.optInAnswered(allow === true),
    onTelemetryOptInChanged: subscribe(telemetryOptInChanged),
  },
});
