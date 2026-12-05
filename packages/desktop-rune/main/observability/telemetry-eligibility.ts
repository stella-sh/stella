import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  ANONYMOUS_COUNTS_ALLOWED_FILE,
  ANONYMOUS_COUNTS_OFF_FILE,
} from "@stella/contracts/telemetry/anonymous-counts";
import { loadLocalPreferences } from "@stella/node-shared/preferences/local-preferences";

const FIRST_REPLY_SEEN_FILE = "first-reply-seen";
const RETIRED_STELLA_MODEL_IN_USE_FILE = "stella-model-in-use";
const UI_FIRST_REPLY_KEY = "stella:anonymous-counts:first-reply";
const CLOSING_MAX_MS = 3 * 24 * 60 * 60_000;

export type FirstReplyCutoff = "open" | "closing" | "closed";

export const runsOnStellaModel = (stellaDataDir: string): boolean => {
  const prefs = loadLocalPreferences(stellaDataDir);
  if (prefs.agentRuntimeEngine === "claude_code_local" || prefs.agentRuntimeEngine === "codex_cli") return false;
  const provider = prefs.modelOverrides?.orchestrator?.split("/")[0]?.trim();
  return !provider || provider === "stella";
};

export class TelemetryEligibility {
  private readonly telemetryDir: string;
  private cutoffCache: { state: FirstReplyCutoff; atMs: number } | null = null;

  constructor(
    private readonly options: {
      stellaDataDirPath: string;
      hasAccount: () => boolean;
    },
  ) {
    this.telemetryDir = path.join(options.stellaDataDirPath, "telemetry");
    try {
      rmSync(path.join(this.telemetryDir, RETIRED_STELLA_MODEL_IN_USE_FILE), { force: true });
    } catch {}
    if (this.readCutoff() === null) {
      const earlier = this.firstReplyBeforeCutoffFile();
      if (earlier) this.writeCutoff(earlier);
    }
  }

  eligible(): boolean {
    return this.onAccountOrStella() || this.cutoff() !== "closed";
  }

  mayCount(): boolean {
    return this.onAccountOrStella() || this.cutoff() === "open";
  }

  cutoff(): FirstReplyCutoff {
    const read = this.cutoffCache ?? this.readCutoff();
    if (!read) return "open";
    this.cutoffCache = read;
    if (read.state === "closing" && Date.now() - read.atMs > CLOSING_MAX_MS) {
      this.writeCutoff("closed");
      return "closed";
    }
    return read.state;
  }

  beginCutoff(): void {
    if (this.cutoff() === "open") this.writeCutoff("closing");
  }

  finishCutoff(): void {
    if (this.cutoff() !== "closed") this.writeCutoff("closed");
  }

  private onAccountOrStella(): boolean {
    if (this.safeHasAccount()) return true;
    try {
      return runsOnStellaModel(this.options.stellaDataDirPath);
    } catch {
      return false;
    }
  }

  private readCutoff(): { state: FirstReplyCutoff; atMs: number } | null {
    let text: string;
    try {
      text = readFileSync(path.join(this.telemetryDir, FIRST_REPLY_SEEN_FILE), "utf8").trim();
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(text) as { state?: unknown; at?: unknown } | number | null;
      if (parsed && typeof parsed === "object" && (parsed.state === "closing" || parsed.state === "closed")) {
        return { state: parsed.state, atMs: typeof parsed.at === "number" ? parsed.at : 0 };
      }
    } catch {}
    return { state: "closed", atMs: 0 };
  }

  private writeCutoff(state: Exclude<FirstReplyCutoff, "open">): void {
    const atMs = Date.now();
    this.cutoffCache = { state, atMs };
    try {
      mkdirSync(this.telemetryDir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(this.telemetryDir, FIRST_REPLY_SEEN_FILE), JSON.stringify({ state, at: atMs }), {
        mode: 0o600,
      });
    } catch {
      // Held in memory for this run.
    }
  }

  private firstReplyBeforeCutoffFile(): Exclude<FirstReplyCutoff, "open"> | null {
    try {
      const parsed = JSON.parse(readFileSync(path.join(this.telemetryDir, "anonymous-counts.json"), "utf8")) as {
        recorded?: { first_reply?: unknown };
        queue?: Array<{ event?: { type?: unknown } }>;
      } | null;
      if (parsed?.recorded?.first_reply === true) {
        const queued = Array.isArray(parsed.queue) && parsed.queue.some((item) => item?.event?.type === "first_reply");
        return queued ? "closing" : "closed";
      }
    } catch {}
    try {
      const ui = JSON.parse(readFileSync(path.join(this.options.stellaDataDirPath, "ui-state.json"), "utf8")) as Record<
        string,
        unknown
      > | null;
      if (ui?.[UI_FIRST_REPLY_KEY] === "1") return "closed";
    } catch {}
    return null;
  }

  syncLauncherMarker(allowed: boolean): void {
    const on = path.join(this.telemetryDir, ANONYMOUS_COUNTS_ALLOWED_FILE);
    const off = path.join(this.telemetryDir, ANONYMOUS_COUNTS_OFF_FILE);
    try {
      if (allowed) {
        rmSync(off, { force: true });
        if (existsSync(on)) return;
        mkdirSync(this.telemetryDir, { recursive: true, mode: 0o700 });
        writeFileSync(on, "", { mode: 0o600 });
      } else {
        if (!existsSync(off)) {
          mkdirSync(this.telemetryDir, { recursive: true, mode: 0o700 });
          writeFileSync(off, "", { mode: 0o600 });
        }
        rmSync(on, { force: true });
      }
    } catch {
      // Left as it was; the next decision tries again.
    }
  }

  private safeHasAccount(): boolean {
    try {
      return this.options.hasAccount();
    } catch {
      return false;
    }
  }
}