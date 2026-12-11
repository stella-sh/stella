import { createElement, useEffect, useReducer, type ComponentType } from "react";

type Settled<T> = PromiseLike<T> & { status?: "pending" | "fulfilled" | "rejected"; value?: T; reason?: unknown };

export type LazyScreen<P> = ComponentType<P> & {
  preload(): PromiseLike<unknown>;
  ready(): boolean;
  begin(): PromiseLike<unknown>;
  readonly lazyId: number;
};

let nextLazyId = 0;

const track = <T,>(promise: Settled<T>): Settled<T> => {
  if (promise.status === "fulfilled" || promise.status === "rejected") return promise;
  promise.status = "pending";
  promise.then(
    (value) => { promise.status = "fulfilled"; promise.value = value; },
    (reason) => { promise.status = "rejected"; promise.reason = reason; },
  );
  return promise;
};

export function lazyScreen<M, P extends object>(load: () => PromiseLike<M>, pick: (module: M) => ComponentType<P>): LazyScreen<P> {
  let loading: Settled<M> | null = null;
  const start = () => (loading ??= track(load() as Settled<M>));
  const preload = () => {
    if (loading?.status === "rejected") loading = null;
    return start();
  };

  function Lazy(props: P) {
    const promise = start();
    const [, settled] = useReducer((n: number) => n + 1, 0);
    // Keyed on what this render saw, not the status when the effect runs: the module can settle
    // between the two, and a render that drew nothing must still be followed by one that draws.
    const pending = promise.status === "pending";
    useEffect(() => {
      if (!pending) return;
      let live = true;
      const done = () => { if (live) settled(); };
      promise.then(done, done);
      return () => { live = false; };
    }, [promise, pending]);
    if (promise.status === "rejected") throw promise.reason;
    if (promise.status !== "fulfilled") return null;
    return createElement(pick(promise.value as M), props);
  }

  return Object.assign(Lazy, { preload, begin: start, ready: () => loading !== null && loading.status !== "pending", lazyId: ++nextLazyId });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- screens of any props
export function useLazyReady(active: boolean, ...screens: LazyScreen<any>[]): boolean {
  if (active) for (const screen of screens) screen.begin();
  const ready = !active || screens.every((screen) => screen.ready());
  const [, settled] = useReducer((n: number) => n + 1, 0);
  const which = screens.map((screen) => screen.lazyId).join(",");
  useEffect(() => {
    if (!active) return;
    let live = true;
    const done = () => { if (live) settled(); };
    for (const screen of screens) screen.preload().then(done, done);
    return () => { live = false; };
  }, [active, which]);
  return ready;
}
