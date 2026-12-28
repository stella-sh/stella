import { DictationSession, type LocalWords } from "@/features/dictation/services/dictation-session";
import { cachedDictationRoute, resolveDictationRoute, type DictationRoute } from "@/features/dictation/services/dictation-transcriber";
import { localModelDictation, onDeviceDictationAvailable } from "@/features/dictation/services/on-device-dictation";
import { pauseGate, spokenText, type TurnGate, type TurnSignal } from "./turn-gate";

const TICK_MS = 40;
const RECYCLE_SILENT_MS = 60_000;
const RECYCLE_QUIET_MS = 1_500;
const RENEW_AGAIN_MS = 10_000;
/** One stream lasts the whole session; the relay ends one at an hour. */
const RENEW_STREAM_MS = 55 * 60_000;
/** The recording behind it is let go of far sooner: it may hold 15 minutes at most. */
const TRIM_MS = 10 * 60_000;
const RENEW_TAIL_MS = 1_500;
/** In a noisy room, this long without a new word counts as nobody talking to Stella. */
const NO_WORDS_IDLE_MS = 5_000;
const LOST_WAITS_MS = [0, 300, 1_000, 2_500];
const CATCH_UP_QUIET_MS = 100;
/** After catching up, how long until the last words have surely arrived; without it, how long they take. */
const CAUGHT_UP_MS = 250;
const WORDS_BEHIND_MS = 750;
const SOUND_BEHIND_MS = 900;
const RETRY_MS = 900;
const HUSH_MS = 60;
/** How far the live words usually run behind the voice. */
const WORD_LAG_MS = 500;
/** Sound that never became a word: let go of after this much quiet. */
const NO_WORDS_MS = 3_000;
const REAL_SPEECH_MS = 600;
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
  onSoon: (text: string, sure: boolean) => void;
  onHeard: (text: string, startedAt: number, endedAt: number) => void;
  onNeedsKey: () => void;
  onFailed: (message: string) => void;
  context: () => Pick<TurnSignal, "asked" | "busy">;
  /** This computer's own speech model, when the copy brings one. */
  words?: () => Promise<LocalWords | null>;
};

/** One line of the test log: what was heard, judged and when. */
export type LiveTrace = (what: string, detail?: Record<string, unknown>) => void;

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
  trace: LiveTrace | null = null;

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
    // The standalone copy requests Muse explicitly. The orb can open before
    // billing is published; don't cache that transient state as local dictation.
    const muse = window.desktop?.platform === "win32" && await window.desktop.liveControl.usesMuse();
    const words = muse ? null : (await this.events.words?.().catch(() => null)) ?? null;
    const route = muse ? "streaming" : words ? "on-device" : await liveRoute();
    if (!this.on || this.run !== run || this.session) return;
    if (route === "needs-key") {
      this.stop();
      this.events.onNeedsKey();
      return;
    }

    // The pause rule decides when to hand over a turn, not when to tear down
    // WASAPI. Phonon can deliver live words without a remote turn judge.
    const continuousLocal = window.desktop?.platform === "win32" && route === "on-device" && !words;
    const session = new DictationSession({ handsFree: true, liveWords: true, continuousLocal, muse, ...(words ? { words } : {}) });
    this.session = session;
    const mine = () => this.session === session && this.on && this.run === run;
    let partial = "";
    let final = "";
    let spoke = false;
    let startedAt = 0;
    let endedAt = 0;
    let soon = "";
    let sure = false;
    let dropped = false;
    // Turns taken from this recording so far: their words, and the speech they were made of.
    let takenWords = 0;
    let takenSpeechMs = 0;
    let triedFor = -1;
    let caughtUpFor = -1;
    let caughtUpAt = 0;
    let wordsAt = 0;
    const openedAt = Date.now();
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
      const words = unheard();
      const sinceWords = words.trim() && wordsAt ? Date.now() - wordsAt : 0;
      const soundQuietMs = speechMs ? audioMs - lastSpeechEndMs : 0;
      // A fan, music or a video can sound like somebody still talking. When no new words come, the person has stopped.
      // And over that same noise a voice can be missed: a word that just arrived was said just now, whatever the meter shows.
      const heard = session.streamsWords && words.trim() !== "" && wordsAt > 0;
      const quietMs = heard ? Math.min(Math.max(soundQuietMs, sinceWords - WORD_LAG_MS), sinceWords + WORD_LAG_MS) : soundQuietMs;
      const reach = session.wordsReachMs;
      const caughtUp = sinceWords >= WORDS_BEHIND_MS || (reach !== null ? reach >= lastSpeechEndMs : caughtUpFor >= lastSpeechEndMs ? Date.now() - caughtUpAt >= CAUGHT_UP_MS : soundQuietMs >= SOUND_BEHIND_MS);
      return { partial: words, speechMs: speechMs - takenSpeechMs, quietMs, soundQuietMs, caughtUp, ...this.events.context() };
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
    let renewing = false;
    let renewAfter = 0;
    /** Nothing said that hasn't been handed over, and nobody talking. */
    const idle = () => {
      const { audioMs, lastSpeechEndMs, speechMs } = session.speechSoFar();
      if (unheard().trim()) return false;
      if (Date.now() - Math.max(wordsAt, openedAt) >= NO_WORDS_IDLE_MS) return true;
      return speechMs <= takenSpeechMs && (!speechMs || audioMs - lastSpeechEndMs >= RECYCLE_QUIET_MS);
    };
    let streamSince = openedAt;
    let turnFromMs = 0;
    /** Times count from here on; the words go on. */
    const recount = () => {
      takenSpeechMs = 0;
      turnFromMs = 0;
      triedFor = -1;
      caughtUpFor = -1;
    };
    /** The live words stopped coming: another stream takes over and hears this turn again. */
    const lost = async () => {
      if (renewing) return;
      renewing = true;
      const since = Date.now();
      for (const pause of LOST_WAITS_MS) {
        if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
        if (!mine() || endedAt) return;
        if (await session.renew(() => true, () => session.speechSoFar().audioMs - turnFromMs, startOver)) {
          renewing = false;
          this.trace?.("stream replaced after it failed", { tookMs: Date.now() - since });
          return;
        }
      }
      if (!mine() || endedAt) return;
      this.trace?.("stream could not be replaced");
      endedAt = Date.now();
      dropped = true;
      void session.cancel().catch(() => undefined);
    };
    /** A new stream counts from nothing. */
    const startOver = () => {
      partial = "";
      final = "";
      soon = "";
      spoke = false;
      takenWords = 0;
      wordsAt = 0;
      streamSince = Date.now();
      recount();
    };
    const tick = () => {
      if (!mine() || endedAt) return;
      const { audioMs, lastSpeechEndMs, speechMs } = session.speechSoFar();
      // The voicing clock excludes consonants and whispering. Never replace
      // that sound with artificial silence on the Muse socket.
      if (!muse && this.gate.keepsListening && speechMs > takenSpeechMs && audioMs - lastSpeechEndMs >= CATCH_UP_QUIET_MS && lastSpeechEndMs > triedFor) {
        triedFor = lastSpeechEndMs;
        if (session.catchUp()) {
          caughtUpFor = lastSpeechEndMs;
          caughtUpAt = Date.now();
        }
      }
      const now = signal();
      if (now.speechMs >= 80) speech();
      // Wait for the final clip (including unvoiced consonants), not just a
      // timer since the last partial. Quiet is measured on the microphone.
      if (continuousLocal && this.gate === pauseGate && now.speechMs > 0) {
        now.quietMs = now.soundQuietMs ?? 0;
        now.voiced = true;
        if ((session.wordsReachMs ?? -1) < lastSpeechEndMs) return;
      }
      if (muse && this.gate === pauseGate) {
        // The relay may hear a quiet word even when the meter misses it.
        now.voiced = now.speechMs > 0 || !!now.partial.trim();
        if (now.partial.trim() && !now.caughtUp) return;
      }
      const verdict = this.gate.judge(now);
      if (verdict === "done" && !now.partial.trim() && (continuousLocal || muse || (this.gate.keepsListening && session.streamsWords && (partial.trim() || now.quietMs < NO_WORDS_MS || now.speechMs < REAL_SPEECH_MS)))) {
        // A cough or a chair, not a turn. Reopening the recording for it would leave the next words waiting on a new connection.
        if (!continuousLocal && now.quietMs < NO_WORDS_MS) return;
        if (continuousLocal) session.takeWords();
        this.trace?.("sound without words", { speechMs: now.speechMs });
        takenSpeechMs = speechMs;
        spoke = false;
        this.events.onPartial("");
      } else if (verdict === "done" && (continuousLocal || muse || this.gate.keepsListening) && session.streamsWords && now.partial.trim()) {
        this.trace?.("turn closed", { text: now.partial, quietMs: now.quietMs, soundQuietMs: now.soundQuietMs, sinceLastWordMs: Date.now() - wordsAt });
        takenWords = wordCount(partial);
        takenSpeechMs = speechMs;
        session.takeWords();
        turnFromMs = audioMs;
        spoke = false;
        soon = "";
        this.events.onPartial("");
        handOver(spokenText(now.partial), now, Date.now() - now.quietMs);
      } else if (verdict === "done") {
        this.trace?.("recording closed", { text: now.partial, quietMs: now.quietMs, speechMs: now.speechMs });
        endedAt = Date.now() - now.quietMs;
        void session.stop().catch(() => undefined);
      } else if (verdict === "soon") {
        const text = spokenText(now.partial);
        const certain = this.gate.sure?.(now.partial) === true;
        if (text && (text !== soon || (certain && !sure))) {
          soon = text;
          sure = certain;
          this.events.onSoon(text, certain);
        }
      } else if (session.trimmable) {
        if (renewing || Date.now() < renewAfter || !idle()) return;
        if (!session.renewable || Date.now() - streamSince < RENEW_STREAM_MS) {
          if (audioMs < TRIM_MS) return;
          session.trim();
          // A model on this computer starts its words over with the sound; a stream goes on counting.
          if (session.renewable) recount();
          else startOver();
          this.trace?.("recording trimmed");
          return;
        }
        renewing = true;
        const startedAt = Date.now();
        void session.renew(idle, () => RENEW_TAIL_MS, startOver).then((renewed) => {
          renewing = false;
          if (!renewed) renewAfter = Date.now() + RENEW_AGAIN_MS;
          this.trace?.(renewed ? "stream renewed" : "stream not renewed", { tookMs: Date.now() - startedAt });
          if (!renewed && session.streamLost) void lost();
        });
      } else if (!now.speechMs && audioMs >= RECYCLE_SILENT_MS && (!speechMs || audioMs - lastSpeechEndMs >= RECYCLE_QUIET_MS)) {
        // A silent stretch is let go of rather than transcribed: nothing is sent while nobody speaks.
        dropped = true;
        this.trace?.("recording renewed after silence");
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
            const before = unheard();
            partial = text;
            const words = unheard();
            if (words !== before) {
              wordsAt = Date.now();
              const { quietMs, speechMs } = signal();
              this.trace?.("words", { text: words, quietMs, speechMs });
            }
            if (words.trim()) speech();
            this.events.onPartial(spokenText(words));
            if (!this.gate.keepsListening) return;
            // The last word lands after the person has already gone quiet: answer it while the gate is still deciding.
            const said = spokenText(words);
            if (said && said !== soon && signal().quietMs >= HUSH_MS) {
              soon = said;
              sure = this.gate.sure?.(words) === true;
              this.events.onSoon(said, sure);
            }
            tick();
          },
          onStreamLost: () => {
            if (mine()) void lost();
          },
          onFinalTranscript: (text) => {
            final = text;
          },
          onStateChange: (state, error) => {
            if (!mine()) return;
            if (state !== "transcribing" && state !== "starting") this.trace?.(`microphone ${state}`, { afterMs: Date.now() - openedAt, ...(error ? { error } : {}) });
            if (state === "listening") {
              this.events.onListening(true);
              this.settle();
              this.ticker = setInterval(tick, TICK_MS);
              if (session.streamLost) void lost();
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