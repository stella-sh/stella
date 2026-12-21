import { handsFreeMessage } from "@stella/contracts/dictation-hands-free";
import { DictationSession } from "@/features/dictation/services/dictation-session";
import { cachedDictationRoute, resolveDictationRoute } from "@/features/dictation/services/dictation-transcriber";

const TICK_MS = 40;
const BARGE_IN_SPEECH_MS = 120;
const MIN_TURN_SPEECH_MS = 300;
const TURN_QUIET_MS = 800;
const HELD_TURN_QUIET_MS = 1_800;
const RECYCLE_SILENT_MS = 30_000;
const RESTART_AFTER_ERROR_MS = 1_200;
const MAX_ERRORS_IN_A_ROW = 2;
const MAX_QUIET_TURNS_IN_A_ROW = 4;
const MIN_CLEAR_LETTERS = 3;

const FILLERS = new Set(["um", "umm", "uh", "uhh", "erm", "er", "hmm", "mm", "mhm", "ah", "oh"]);
const TURN_HOLDERS = new Set(["and", "then", "but", "or", "so", "to", "the", "a", "an", "of", "with", "in", "on", "for", "into", "from", "my", "that", "because", "if", "after", "before", "like", "um", "uh", "erm"]);

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

const holdsTurn = (partial: string): boolean => {
  const trimmed = partial.trim();
  if (!trimmed) return false;
  if (/[,;:–—-]$/u.test(trimmed)) return true;
  const last = wordsOf(trimmed).at(-1);
  return last !== undefined && TURN_HOLDERS.has(last);
};

export type HeardDirection = { text: string; clear: boolean };

export function heardDirection(transcript: string): HeardDirection | null {
  const text = handsFreeMessage(transcript).trim();
  if (!text) return null;
  const meaningful = wordsOf(text).filter((word) => !FILLERS.has(word));
  const letters = meaningful.join("").replace(/[^\p{L}\p{N}]/gu, "").length;
  if (meaningful.length === 0) return null;
  return { text, clear: letters >= MIN_CLEAR_LETTERS && !holdsTurn(text) };
}

export type LiveVoiceEvents = {
  onListening: (listening: boolean) => void;
  onPartial: (text: string) => void;
  onSpeech: () => void;
  onHeard: (heard: HeardDirection) => void;
  onNeedsKey: () => void;
  onFailed: (message: string) => void;
};

/**
 * Hands-free directions: one dictation session per spoken turn, ended by a pause (held longer after a word that
 * leaves the sentence open), then the next session opens at once. Speech is reported as soon as it starts so a
 * running action can be paused before the words are transcribed.
 */
export class LiveVoice {
  private on = false;
  private generation = 0;
  private session: DictationSession | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private errorsInARow = 0;
  private quietTurnsInARow = 0;

  constructor(private readonly events: LiveVoiceEvents) {}

  get active(): boolean {
    return this.on;
  }

  start(): void {
    if (this.on) return;
    this.release();
    this.on = true;
    this.errorsInARow = 0;
    this.quietTurnsInARow = 0;
    void this.openTurn(this.generation);
  }

  stop(): void {
    const wasOn = this.on;
    this.on = false;
    this.release();
    if (wasOn) {
      this.events.onPartial("");
      this.events.onListening(false);
    }
  }

  private release(): void {
    this.generation += 1;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.clearTicker();
    const session = this.session;
    this.session = null;
    if (session) void session.cancel().catch(() => undefined);
  }

  private end(failure?: string): void {
    this.stop();
    if (failure !== undefined) this.events.onFailed(failure);
  }

  private clearTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  private current(generation: number): boolean {
    return this.on && this.generation === generation;
  }

  private scheduleNextTurn(generation: number, delayMs: number): void {
    if (!this.current(generation)) return;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.openTurn(generation);
    }, delayMs);
  }

  private async openTurn(generation: number): Promise<void> {
    if (!this.current(generation) || this.session) return;
    const cached = cachedDictationRoute();
    const resolved = cached ?? (await resolveDictationRoute().catch(() => "needs-key" as const));
    if (!this.current(generation) || this.session) return;
    if (resolved === "needs-key") {
      this.stop();
      this.events.onNeedsKey();
      return;
    }

    const session = new DictationSession({ handsFree: true });
    this.session = session;
    const mine = () => this.session === session && this.current(generation);
    let partial = "";
    let spoke = false;
    let ending = false;
    let recycled = false;
    let final = "";

    const tick = () => {
      if (!mine() || ending) return;
      const { audioMs, speechMs, lastSpeechEndMs } = session.speechSoFar();
      if (!spoke && speechMs >= BARGE_IN_SPEECH_MS) {
        spoke = true;
        this.events.onSpeech();
      }
      if (speechMs >= MIN_TURN_SPEECH_MS) {
        const quietMs = audioMs - lastSpeechEndMs;
        if (quietMs >= (holdsTurn(partial) ? HELD_TURN_QUIET_MS : TURN_QUIET_MS)) {
          ending = true;
          void session.stop().catch(() => undefined);
        }
      } else if (audioMs >= RECYCLE_SILENT_MS) {
        ending = true;
        recycled = true;
        void session.cancel().catch(() => undefined);
      }
    };

    try {
      await session.start(
        {
          onNeedsKey: () => {
            if (!mine()) return;
            this.stop();
            this.events.onNeedsKey();
          },
          onPartialTranscript: (text) => {
            if (!mine()) return;
            partial = text;
            if (!spoke && text.trim()) {
              spoke = true;
              this.events.onSpeech();
            }
            this.events.onPartial(text);
          },
          onFinalTranscript: (text) => {
            final = text;
          },
          onStateChange: (state, error) => {
            if (!mine()) return;
            if (state === "listening") {
              this.events.onListening(true);
              this.clearTicker();
              this.ticker = setInterval(tick, TICK_MS);
              return;
            }
            if (state !== "idle" && state !== "error") return;
            this.clearTicker();
            this.session = null;
            this.events.onPartial("");
            if (state === "error") {
              this.errorsInARow += 1;
              if (this.errorsInARow >= MAX_ERRORS_IN_A_ROW) return this.end(error ?? "");
              return this.scheduleNextTurn(generation, RESTART_AFTER_ERROR_MS);
            }
            const heard = recycled ? null : heardDirection(final);
            if (heard) {
              this.errorsInARow = 0;
              this.quietTurnsInARow = 0;
              this.events.onHeard(heard);
            } else if (++this.quietTurnsInARow >= MAX_QUIET_TURNS_IN_A_ROW) {
              return this.stop();
            }
            this.scheduleNextTurn(generation, 0);
          },
        },
        { route: Promise.resolve(resolved), captureId: crypto.randomUUID() },
      );
    } catch (error) {
      if (!mine()) return;
      this.session = null;
      this.clearTicker();
      this.end((error as Error).message);
    }
  }
}