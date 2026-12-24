import { MIN_KNOWN_LENGTH } from "@stella/node-shared/browser/secret-masking.js";
import { registerSleepHold, takeSleepCarry } from "./sleep-holds.js";

/**
 * Values typed with use_secure_value since Stella started, by any task, with when each was typed. Memory only: never
 * saved or logged. While the runtime sleeps or restarts the app holds them; signing out drops the ones typed before it.
 * Short codes made only of digits also turn up as ordinary numbers, so those stay for an hour.
 */
const CARRY_KEY = "entered-values";
const SHORT_CODE = /^\d{1,8}$/;
const SHORT_CODE_MS = 60 * 60_000;
type Entry = [value: string, at: number];

const values = new Map<string, number>();
let held = false;

const until = (value: string, at: number): number | undefined =>
  SHORT_CODE.test(value) ? at + SHORT_CODE_MS : undefined;

const dropOldCodes = (): void => {
  const now = Date.now();
  for (const [value, at] of values) if ((until(value, at) ?? Infinity) <= now) values.delete(value);
};

const adopt = (): void => {
  for (const [value, at] of (takeSleepCarry(CARRY_KEY) as { values: Entry[] } | undefined)?.values ?? []) {
    values.set(value, at);
  }
  dropOldCodes();
  if (held || values.size === 0) return;
  held = true;
  registerSleepHold({
    key: CARRY_KEY,
    blocker: () => null,
    carry: () => {
      dropOldCodes();
      return values.size > 0 ? { values: [...values] } : undefined;
    },
  });
};

/** Each value, with the time it leaves the list if it does. */
export const enteredValues = (): [value: string, until: number | undefined][] => {
  adopt();
  return [...values].map(([value, at]) => [value, until(value, at)]);
};

export const rememberEnteredValue = (value: string): void => {
  if (value.length < MIN_KNOWN_LENGTH) return;
  adopt();
  values.set(value, Date.now());
  adopt();
};

export const forgetEnteredValuesBefore = (time: number): void => {
  adopt();
  for (const [value, at] of values) if (at <= time) values.delete(value);
};

/** The same for what the app holds while the runtime sleeps. */
export const forgetCarriedValuesBefore = (carry: Record<string, unknown> | undefined, time: number | undefined): void => {
  const carried = carry?.[CARRY_KEY] as { values: Entry[] } | undefined;
  if (carried && time) carried.values = carried.values.filter(([, at]) => at > time);
};
