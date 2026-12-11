import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ANONYMOUS_COUNTS_ALLOWED_FILE } from "@stella/contracts/telemetry/anonymous-counts";
import { loadLocalPreferences } from "@stella/node-shared/preferences/local-preferences";

/**
 * Written when a message goes to Stella's model signed out, holding the model choice's revision then
 * (preferences.json `modelRevision`, which goes up on every change of the model choice, by any writer). It
 * stands only while the revision is unchanged: any switch, even away and back, needs a new message.
 */
const STELLA_MODEL_IN_USE_FILE = "stella-model-in-use";

/**
 * Whether this computer's assistant runs on Stella's own models (Starter AI while signed out, Stella's hosted
 * models signed in): no Claude, ChatGPT or Gemini plan, no API key of another provider, no local model.
 */
export const runsOnStellaModel = (stellaDataDir: string): boolean => {
  const prefs = loadLocalPreferences(stellaDataDir);
  if (prefs.agentRuntimeEngine === "claude_code_local" || prefs.agentRuntimeEngine === "codex_cli") return false;
  const provider = prefs.modelOverrides?.orchestrator?.split("/")[0]?.trim();
  return !provider || provider === "stella";
};

/**
 * Local first: Stella sends counts and telemetry only while this computer is signed in to a Stella account, or,
 * signed out, while it uses Stella's model: from the first message sent to it until the assistant is moved to
 * another AI (then a new message on Stella's model is needed again). Signed out on the user's own plan, keys or
 * local models, nothing is sent and nothing waits to be sent later. The user's switches in Settings › Privacy
 * still decide on top of this. Read from disk for each decision (no network).
 */
export class TelemetryEligibility {
  private readonly telemetryDir: string;

  constructor(
    private readonly options: {
      stellaDataDirPath: string;
      /** Signed in to a Stella account here, from what is stored (no network). */
      hasAccount: () => boolean;
    },
  ) {
    this.telemetryDir = path.join(options.stellaDataDirPath, "telemetry");
  }

  private get inUseFile(): string {
    return path.join(this.telemetryDir, STELLA_MODEL_IN_USE_FILE);
  }

  eligible(): boolean {
    if (this.safeHasAccount()) return true;
    const revision = this.stellaModelRevision();
    if (revision === null) {
      this.forgetStellaModel();
      return false;
    }
    let noted: string;
    try {
      noted = readFileSync(this.inUseFile, "utf8").trim();
    } catch {
      return false;
    }
    if (noted === String(revision)) return true;
    this.forgetStellaModel();
    return false;
  }

  /**
   * The model choice changed (any writer): a Stella-model use noted for an earlier choice no longer stands,
   * signed in or not, so a later sign-out starts from nothing.
   */
  modelChanged(): void {
    const revision = this.stellaModelRevision();
    let noted: string | null = null;
    try {
      noted = readFileSync(this.inUseFile, "utf8").trim();
    } catch {}
    if (noted !== null && (revision === null || noted !== String(revision))) this.forgetStellaModel();
  }

  /** The model choice's revision while it is Stella's model, else null. */
  private stellaModelRevision(): number | null {
    try {
      if (!runsOnStellaModel(this.options.stellaDataDirPath)) return null;
      return loadLocalPreferences(this.options.stellaDataDirPath).modelRevision;
    } catch {
      return null;
    }
  }

  /** A message was sent from this computer: signed out on Stella's model, that starts its use of it. */
  noteMessageSent(): void {
    if (this.safeHasAccount()) return;
    const revision = this.stellaModelRevision();
    if (revision === null) {
      this.forgetStellaModel();
      return;
    }
    try {
      mkdirSync(this.telemetryDir, { recursive: true, mode: 0o700 });
      writeFileSync(this.inUseFile, String(revision), { mode: 0o600 });
    } catch {
      // Not written: this send isn't counted, nothing else changes.
    }
  }

  /**
   * The file launchers read before they count or send setup outcomes (they run before Stella and can't tell
   * on their own): there while counts may go, gone otherwise.
   */
  syncLauncherMarker(allowed: boolean): void {
    const marker = path.join(this.telemetryDir, ANONYMOUS_COUNTS_ALLOWED_FILE);
    try {
      if (allowed) {
        if (existsSync(marker)) return;
        mkdirSync(this.telemetryDir, { recursive: true, mode: 0o700 });
        writeFileSync(marker, "", { mode: 0o600 });
      } else {
        rmSync(marker, { force: true });
      }
    } catch {
      // Left as it was; the next decision tries again.
    }
  }

  private forgetStellaModel(): void {
    try {
      rmSync(this.inUseFile, { force: true });
    } catch {}
  }

  private safeHasAccount(): boolean {
    try {
      return this.options.hasAccount();
    } catch {
      return false;
    }
  }
}