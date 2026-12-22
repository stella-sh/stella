import { pauseGate, type TurnGate, type TurnSignal } from "./turn-gate";

/** How likely each reading of the words so far is: a finished request, one still being said, talk for someone else, or "stop". */
export type TurnVerdict = { act: number; wait: number; aside: number; stop: number };

export type TurnQuestion = {
  heard: string;
  /** The last few exchanges, oldest first: what they asked for and what Stella answered, so "more" and "the other one" make sense. */
  recent: readonly { said: string; reply: string | null }[];
  /** What they were telling someone else a moment before this. */
  aside: string | null;
  doing: string | null;
  /** The app in front: a call or a game makes talk to other people likelier. */
  app: string | null;
  asked: boolean;
  /** These words came straight after the last ones handed over: they may be the end of that sentence. */
  goesOn?: boolean;
  quietMs: number;
};

export type DecisionTuning = {
  /** Quiet needed before acting, by how sure the judge is. First match wins. */
  actAfter: readonly { sure: number; quietMs: number }[];
  soonSure: number;
  stopSure: number;
  asideSure: number;
  asideQuietMs: number;
  /** A silence this long asks again, now telling the judge how long it has been. */
  askAgainAtMs: readonly number[];
  /** From this much quiet the answer is worked out ahead, however unsure the judge is. */
  soonQuietMs: number;
  giveUpQuietMs: number;
  /** With no answer by this much quiet, the pause rule decides, once the judge has had this long with these words. */
  noAnswerQuietMs: number;
  noAnswerWaitMs: number;
};

export const DECISION_TUNING: DecisionTuning = {
  actAfter: [
    { sure: 0.85, quietMs: 200 },
    { sure: 0.6, quietMs: 400 },
    { sure: 0.45, quietMs: 800 },
  ],
  soonSure: 0.6,
  stopSure: 0.6,
  asideSure: 0.5,
  asideQuietMs: 700,
  askAgainAtMs: [500, 1_000],
  soonQuietMs: 900,
  giveUpQuietMs: 1_800,
  noAnswerQuietMs: 1_000,
  noAnswerWaitMs: 700,
};

export type TurnReading = "act" | "stop" | "aside" | "unsure";

export type DecisionGate = TurnGate & {
  /** What the last turn handed over was taken for. */
  readonly reading: TurnReading;
};

const SURE = 0.85;
const RECENT_KEPT = 3;
/** Words this soon after talk for someone else may well carry on with it. */
const ASIDE_LASTS_MS = 3_000;
/** Words this soon after a sentence was handed over may be its end. */
const GOES_ON_MS = 2_500;
const PLAIN_STOP = /^(?:(?:ok|okay|no|wait|please) )*stop(?: it| now| please| stop)*$/u;
const PLAIN_STOP_QUIET_MS = 200;
const STILL_TALKING_MS = 500;

export const sameWords = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Judges every change in the live transcript as it arrives, so the answer is usually already here when the person falls
 * silent and only a short breath has to pass before acting. Falls back to pauses when the judge doesn't answer.
 */
export function createDecisionGate(
  ask: (question: TurnQuestion) => Promise<TurnVerdict | null>,
  around: () => { doing: string | null; app: string | null; reply: string | null } = () => ({ doing: null, app: null, reply: null }),
  tuning: DecisionTuning = DECISION_TUNING,
  trace?: (what: string, detail?: Record<string, unknown>) => void,
): DecisionGate {
  let recent: { said: string; reply: string | null }[] = [];
  let lastAside = { text: "", at: 0 };
  let aside: string | null = null;
  let handedAt = 0;
  let goesOn = false;
  let askedKey = "";
  let newWordsAt = 0;
  let askedQuiet = 0;
  let turn = 0;
  let verdict: { key: string; quietMs: number; value: TurnVerdict } | null = null;
  let reading: TurnReading = "unsure";

  const consider = (signal: TurnSignal, key: string) => {
    const reached = tuning.askAgainAtMs.filter((at) => signal.quietMs >= at).at(-1) ?? 0;
    if (key === askedKey && reached <= askedQuiet) return;
    if (key !== askedKey) newWordsAt = Date.now();
    if (!askedKey) {
      aside = Date.now() - lastAside.at < ASIDE_LASTS_MS ? lastAside.text : null;
      goesOn = Date.now() - handedAt < GOES_ON_MS;
    }
    askedKey = key;
    askedQuiet = reached;
    const mine = turn;
    const askedAt = Date.now();
    const { doing, app, reply } = around();
    const last = recent.at(-1);
    if (last && reply) last.reply = reply;
    void ask({ heard: signal.partial.trim(), recent, aside, doing, app, asked: signal.asked, goesOn, quietMs: reached }).then(
      (value) => {
        trace?.("judged", { heard: signal.partial.trim(), toldQuietMs: reached, tookMs: Date.now() - askedAt, ...(value ?? { answer: null }) });
        if (!value || mine !== turn || askedKey !== key) return;
        if (verdict?.key === key && verdict.quietMs > reached) return;
        verdict = { key, quietMs: reached, value };
      },
      () => undefined,
    );
  };

  const close = (as: TurnReading, text: string): "done" => {
    reading = as;
    if (text.trim()) trace?.("decided", { as, text: text.trim() });
    // Everything handed over, sure or not: the next words may go on from it.
    if ((as === "act" || as === "unsure") && text.trim()) {
      recent = [...recent, { said: text.trim(), reply: null }].slice(-RECENT_KEPT);
      handedAt = Date.now();
    }
    if (as === "aside") lastAside = { text: text.trim(), at: Date.now() };
    turn += 1;
    verdict = null;
    askedKey = "";
    askedQuiet = 0;
    return "done";
  };

  return {
    keepsListening: true,
    get reading() {
      return reading;
    },
    judge(signal) {
      const { partial, quietMs } = signal;
      const key = sameWords(partial);
      if (key) consider(signal, key);
      if (PLAIN_STOP.test(key) && quietMs >= PLAIN_STOP_QUIET_MS) return close("stop", partial);
      const known = key && verdict?.key === key ? verdict.value : null;
      if (!known) {
        // Words often land after the voice has stopped: they get their answer before the pause may end the turn.
        if (quietMs < tuning.noAnswerQuietMs || (key && Date.now() - newWordsAt < tuning.noAnswerWaitMs)) return "more";
        return pauseGate.judge(signal) === "done" ? close(key ? "act" : "unsure", partial) : "more";
      }
      if (known.stop >= tuning.stopSure) return close("stop", partial);
      const caughtUp = signal.caughtUp !== false;
      if (caughtUp && tuning.actAfter.some((step) => known.act >= step.sure && quietMs >= step.quietMs)) return close("act", partial);
      if (known.aside >= tuning.asideSure && quietMs >= tuning.asideQuietMs) return close("aside", partial);
      // Mid-sentence and the voice still there: the words are only running late. A fan sounds the same, so not for long.
      const late = known.wait >= 0.5 && (signal.soundQuietMs ?? quietMs) < STILL_TALKING_MS;
      if (quietMs >= tuning.giveUpQuietMs * (late ? 2 : 1)) return close("unsure", partial);
      return known.act >= tuning.soonSure || (quietMs >= tuning.soonQuietMs && known.aside < tuning.asideSure) ? "soon" : "more";
    },
    sure: (partial) => verdict?.key === sameWords(partial) && verdict.value.act >= SURE,
    forStella: (text) => reading !== "aside" && !!sameWords(text),
  };
}