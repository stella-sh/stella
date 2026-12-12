import { useEffect, useRef, useState } from "react";

type Held<T> = {
  value: T;
  minimumVisibleMs: number;
};

type Pending<T> = Held<T> & {
  settleMs: number;
  since: number;
};

/**
 * `value`, except that a shown value stays up at least `minimumVisibleMs`, and a new one replaces it only once it has
 * been the live value for `settleMs` (so a state that lasts a moment never flashes up).
 * `keepsTurn(waiting, next)`: a value waiting for its turn that a newer one must not take the place of (a quick step
 * that ended while the one before it was still held); it shows in its turn, and the newest value after it.
 * `replacesNow(shown, next)`: a value that takes the shown one's place at once (the same thing, better named).
 */
export function useMinimumVisibleValue<T>(
  value: T,
  minimumVisibleMs: number,
  isEqual: (a: T, b: T) => boolean = Object.is,
  settleMs = 0,
  keepsTurn?: (waiting: T, next: T) => boolean,
  replacesNow?: (shown: T, next: T) => boolean,
): T {
  const [visibleValue, setVisibleValue] = useState(value);
  const visibleRef = useRef<Held<T>>({ value, minimumVisibleMs });
  const visibleSinceRef = useRef(performance.now());
  const pendingRef = useRef<Pending<T> | null>(null);
  const timerRef = useRef<number | null>(null);
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const keepsTurnRef = useRef(keepsTurn);
  keepsTurnRef.current = keepsTurn;
  const replacesNowRef = useRef(replacesNow);
  replacesNowRef.current = replacesNow;
  const latestRef = useRef<Pending<T> | null>(null);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const remainingMs = (pending: Pending<T>) =>
      Math.max(
        0,
        visibleRef.current.minimumVisibleMs -
          (performance.now() - visibleSinceRef.current),
        pending.settleMs - (performance.now() - pending.since),
      );
    const show = (held: Held<T>) => {
      visibleRef.current = held;
      visibleSinceRef.current = performance.now();
      pendingRef.current = null;
      setVisibleValue(held.value);
      const latest = latestRef.current;
      if (latest && !isEqualRef.current(latest.value, held.value)) {
        pendingRef.current = latest;
        showPendingWhenReady();
      }
    };
    const showPendingWhenReady = () => {
      clearTimer();
      const pending = pendingRef.current;
      if (!pending) return;
      const wait = remainingMs(pending);
      if (wait === 0) {
        if (!isEqualRef.current(pending.value, visibleRef.current.value)) {
          show(pending);
        } else {
          pendingRef.current = null;
        }
        return;
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        const next = pendingRef.current;
        if (!next) return;
        if (!isEqualRef.current(next.value, visibleRef.current.value)) {
          show(next);
        } else {
          pendingRef.current = null;
        }
      }, wait);
    };

    const was = pendingRef.current;
    const latestWas = latestRef.current;
    const since = latestWas && isEqualRef.current(latestWas.value, value) ? latestWas.since : performance.now();
    const next = { value, minimumVisibleMs, settleMs, since };
    latestRef.current = next;
    if (!isEqualRef.current(value, visibleRef.current.value) && replacesNowRef.current?.(visibleRef.current.value, value)) {
      clearTimer();
      const since = visibleSinceRef.current;
      show(next);
      visibleSinceRef.current = since;
      return;
    }
    if (was && !isEqualRef.current(was.value, value) && keepsTurnRef.current?.(was.value, value)) return;
    if (isEqualRef.current(value, visibleRef.current.value)) {
      pendingRef.current = null;
      clearTimer();
      return;
    }
    pendingRef.current = next;
    showPendingWhenReady();
  }, [minimumVisibleMs, settleMs, value]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );
  return visibleValue;
}
