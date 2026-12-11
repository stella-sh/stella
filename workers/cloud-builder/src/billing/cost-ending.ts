import {
  COST_ENDED_BY,
  COST_PLATFORMS,
  COST_REASON_PATTERN,
  type CostEndedBy,
  type CostPlatform,
} from "@stella/contracts/billing-tariffs";
import { literal, optional, string } from "../owner-store/args.js";

/** Who ended an attempt and why, as the Worker side of a metered stream tells its owner store. */
export type CostEnding = { endedBy?: CostEndedBy; reason?: string; platform?: CostPlatform };

export const costEndingArgs = {
  endedBy: optional(literal(...COST_ENDED_BY)),
  reason: optional(string({ pattern: COST_REASON_PATTERN })),
  platform: optional(literal(...COST_PLATFORMS)),
};

/** The ending's fields with nothing undefined in them, ready to spread into a CostEntry. */
export const costEnding = (input: CostEnding): CostEnding => ({
  ...(input.endedBy ? { endedBy: input.endedBy } : {}),
  ...(input.reason ? { reason: input.reason } : {}),
  ...(input.platform ? { platform: input.platform } : {}),
});

const DESKTOP_ORIGIN = /^(stella-app:\/\/desktop|null|http:\/\/(localhost|127\.0\.0\.1):[0-9]+)$/;
const PHONE_AGENT = /CFNetwork|Darwin\/|okhttp|Android|iPhone|iPad/i;

/**
 * Coarse platform of a request to a person-facing route (read-aloud, dictation): the desktop app (its own
 * origins, or Rune's UI, whose fetch and sockets are Bun's: no Origin, a `Bun/` agent), a browser page on any
 * https origin (stella.sh/chat), the phone app's native networking (iOS CFNetwork, Android okhttp), and
 * everything else (scripts, the cloud).
 */
export const requestPlatform = (request: Request): CostPlatform => {
  // The apps say which they are (`?platform=` on sockets, which carry no custom headers); otherwise infer it.
  const stated = new URL(request.url).searchParams.get("platform") ?? request.headers.get("x-stella-platform");
  if (stated && (COST_PLATFORMS as readonly string[]).includes(stated)) return stated as CostPlatform;
  const origin = request.headers.get("origin") ?? "";
  if (DESKTOP_ORIGIN.test(origin)) return "desktop";
  if (origin.startsWith("https://")) return "web";
  const agent = request.headers.get("user-agent") ?? "";
  if (PHONE_AGENT.test(agent)) return "phone";
  if (/Bun\/|Electron|Chrome\/|Safari\//.test(agent)) return "desktop";
  return "cloud";
};
