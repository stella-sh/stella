import { DictationSession } from "@/features/dictation/services/dictation-session";
import { cachedDictationRoute, resolveDictationRoute, type DictationRoute } from "@/features/dictation/services/dictation-transcriber";
import { localModelDictation, onDeviceDictationAvailable } from "@/features/dictation/services/on-device-dictation";
import { pauseGate, spokenText, type TurnGate, type TurnSignal } from "./turn-gate";

const TICK_MS = 40;
const RECYCLE_SILENT_MS = 60_000;
const RECYCLE_QUIET_MS = 1_500;
const CATCH_UP_QUIET_MS = 100;
/** After catching up, how long until the last words have surely arrived; without it, how long they take. */
const CAUGHT_UP_MS = 250;
const WORDS_BEHIND_MS = 900;
const RETRY_MS = 900;
const HUSH_MS = 60;
const MAX_FAILURES = 4;

const wordCount = (text: string): number => text.trim().split(/\s+/u).filter(Boolean).length;

/** Turns are judged on words as they are said. A route that only answers afterwards gives way to this computer's own model. */
const liveRoute = async (): Promise<DictationRoute> => {
  const route = cachedDictationRoute() ?? (await resolveDictationRoute().catch(() => "needs-key" as const));
  if (route !== "openrouter" && route !== "managed") return route;
  return (await localModelDictation()) && (await onDeviceDictationAvailable()) ? "on-device" : route;
};

export type LiveVoiceEvents = {
  onListening: (listening: boolean) => void;
  /** The first sound of speech in a turn. */
  onSpeech: () => void;
  onPartial: (text: string) => void;
  /** Probably finished: worth working out the answer already. */
  onSoon: (text: string) => void;
  onHeard: (text: string, startedAt: number, endedAt: number) => void;
  onNeedsKey: () => void;
  onFailed: (message: string) => void;
  context: () => Pick<TurnSignal, "asked" | "busy">;
};

/**
 * The open microphone. It listens until it is stopped: one dictation session per spoken turn, the next opening the
 * moment the last one ends, so somebody who keeps talking is never cut off and silence never closes it.
 */
export class LiveVoice {
  private on = false;
  private run = 0;
  private session: DictationSession | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;

  constructor(
    private readonly events: LiveVoiceEvents,
    public gate: TurnGate = pauseGate,
  ) {}

  get active(): boolean {
    return this.on;
  }

  start(): void {
    if (this.on) return;
    this.on = true;
    this.failures = 0;
    void this.listen(++this.run);
  }

  stop(): void {
    const was = this.on;
    this.on = false;
    this.run += 1;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.settle();
    const session = this.session;
    this.session = null;
    if (session) void session.cancel().catch(() => undefined);
    if (!was) return;
    this.events.onPartial("");
    this.events.onListening(false);
  }

  private settle(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  private again(run: number, wait: number): void {
    if (!this.on || this.run !== run) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.listen(run);
    }, wait);
  }

  private async listen(run: number): Promise<void> {
    if (!this.on || this.run !== run || this.session) return;
    const route = await liveRoute();
    if (!this.on || this.run !== run || this.session) return;
    if (route === "needs-key") {
      this.stop();
      this.events.onNeedsKey();
      return;
    }

    const session = new DictationSession({ handsFree: true, liveWords: true });
    this.session = session;
    const mine = () => this.session === session && this.on && this.run === run;
    let partial = "";
    let final = "";
    let spoke = false;
    let startedAt = 0;
    let endedAt = 0;
    let soon = "";
    let dropped = false;
    // Turns taken from this recording so far: their words, and the speech they were made of.
    let takenWords = 0;
    let takenSpeechMs = 0;
    let triedFor = -1;
    let caughtUpFor = -1;
    let caughtUpAt = 0;
    const unheard = () => (takenWords ? partial.trim().split(/\s+/u).slice(takenWords).join(" ") : partial);

    const speech = () => {
      if (spoke) return;
      spoke = true;
      const { audioMs, speechMs } = session.speechSoFar();
      startedAt = Date.now() - Math.min(audioMs, speechMs - takenSpeechMs);
      this.events.onSpeech();
    };
    const signal = (): TurnSignal => {
      const { audioMs, speechMs, lastSpeechEndMs } = session.speechSoFar();
      const quietMs = speechMs ? audioMs - lastSpeechEndMs : 0;
      const reach = session.wordsReachMs;
      const caughtUp = reach !== null ? reach >= lastSpeechEndMs : caughtUpFor >= lastSpeechEndMs ? Date.now() - caughtUpAt >= CAUGHT_UP_MS : quietMs >= WORDS_BEHIND_MS;
      return { partial: unheard(), speechMs: speechMs - takenSpeechMs, quietMs, caughtUp, ...this.events.context() };
    };
    const handOver = (text: string, context: TurnSignal, at: number) => {
      if (!text) return;
      const from = startedAt || at;
      this.failures = 0;
      void Promise.resolve(this.gate.forStella(text, context)).then(
        (mineToHear) => {
          if (mineToHear && this.on && this.run === run) this.events.onHeard(text, from, at);
        },
        () => undefined,
      );
    };
    const tick = () => {
      if (!mine() || endedAt) return;
      const { audioMs, lastSpeechEndMs, speechMs } = session.speechSoFar();
      if (this.gate.keepsListening && speechMs > takenSpeechMs && audioMs - lastSpeechEndMs >= CATCH_UP_QUIET_MS && lastSpeechEndMs > triedFor) {
        triedFor = lastSpeechEndMs;
        if (session.catchUp()) {
          caughtUpFor = lastSpeechEndMs;
          caughtUpAt = Date.now();
        }
      }
      const now = signal();
      if (now.speechMs >= 80) speech();
      const verdict = this.gate.judge(now);
      if (verdict === "done" && this.gate.keepsListening && session.streamsWords && now.partial.trim()) {
        takenWords = wordCount(partial);
        takenSpeechMs = speechMs;
        session.takeWords();
        spoke = false;
        soon = "";
        this.events.onPartial("");
        handOver(spokenText(now.partial), now, Date.now() - now.quietMs);
      } else if (verdict === "done") {
        endedAt = Date.now() - now.quietMs;
        void session.stop().catch(() => undefined);
      } else if (verdict === "soon") {
        const text = spokenText(now.partial);
        if (text && text !== soon) {
          soon = text;
          this.events.onSoon(text);
        }
      } else if (!now.speechMs && audioMs >= RECYCLE_SILENT_MS && (!speechMs || audioMs - lastSpeechEndMs >= RECYCLE_QUIET_MS)) {
        // A silent stretch is let go of rather than transcribed: nothing is sent while nobody speaks.
        dropped = true;
        endedAt = Date.now();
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
            const words = unheard();
            if (words.trim()) speech();
            this.events.onPartial(spokenText(words));
            if (!this.gate.keepsListening) return;
            // The last word lands after the person has already gone quiet: answer it while the gate is still deciding.
            const said = spokenText(words);
            if (said && said !== soon && signal().quietMs >= HUSH_MS) {
              soon = said;
              this.events.onSoon(said);
            }
            tick();
          },
          onFinalTranscript: (text) => {
            final = text;
          },
          onStateChange: (state, error) => {
            if (!mine()) return;
            if (state === "listening") {
              this.events.onListening(true);
              this.settle();
              this.ticker = setInterval(tick, TICK_MS);
              return;
            }
            if (state !== "idle" && state !== "error") return;
            this.settle();
            this.session = null;
            if (state === "error") {
              if (++this.failures >= MAX_FAILURES) {
                this.stop();
                this.events.onFailed(error ?? "");
                return;
              }
              this.again(run, RETRY_MS);
              return;
            }
            // The next turn opens first: nothing said while this one is being handed over is lost.
            void this.listen(run);
            const text = dropped ? "" : spokenText(takenWords ? unheard() : final || partial);
            const context = signal();
            this.events.onPartial("");
            handOver(text, context, endedAt || Date.now());
          },
        },
        { route: Promise.resolve(route), captureId: crypto.randomUUID() },
      );
    } catch (error) {
      if (!mine()) return;
      this.session = null;
      this.settle();
      this.stop();
      this.events.onFailed((error as Error).message);
    }
  }
}