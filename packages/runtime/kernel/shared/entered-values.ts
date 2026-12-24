import { registerSleepHold, takeSleepCarry } from "./sleep-holds.js";

/**
 * Values typed with use_secure_value since Stella started, by any task, with when each was typed. Memory only: never
 * saved or logged. While the runtime sleeps or restarts the app holds them; signing out drops the ones typed before it.
 */
const CARRY_KEY = "entered-values";
type Entry = [value: string, at: number];

const values = new Map<string, number>();
let held = false;

const adopt = (): void => {
  for (const [value, at] of (takeSleepCarry(CARRY_KEY) as { values: Entry[] } | undefined)?.values ?? []) {
    values.set(value, at);
  }
  if (held || values.size === 0) return;
  held = true;
  registerSleepHold({
    key: CARRY_KEY,
    blocker: () => null,
    carry: () => (values.size > 0 ? { values: [...values] } : undefined),
  });
};

export const enteredValues = (): Iterable<string> => {
  adopt();
  return values.keys();
};

export const rememberEnteredValue = (value: string): void => {
  if (!value) return;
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