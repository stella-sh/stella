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
 */
export function useMinimumVisibleValue<T>(
  value: T,
  minimumVisibleMs: number,
  isEqual: (a: T, b: T) => boolean = Object.is,
  settleMs = 0,
): T {
  const [visibleValue, setVisibleValue] = useState(value);
  const visibleRef = useRef<Held<T>>({ value, minimumVisibleMs });
  const visibleSinceRef = useRef(performance.now());
  const pendingRef = useRef<Pending<T> | null>(null);
  const timerRef = useRef<number | null>(null);
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;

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

    if (isEqualRef.current(value, visibleRef.current.value)) {
      pendingRef.current = null;
      clearTimer();
      return;
    }

    const was = pendingRef.current;
    const since = was && isEqualRef.current(was.value, value) ? was.since : performance.now();
    pendingRef.current = { value, minimumVisibleMs, settleMs, since };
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
