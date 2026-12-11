// How a desktop API module declares what the UI may call. A module is a factory returning
// `{ <namespace>: { <method>: … } }`; the UI sees each namespace on its window's `window.desktop`
// (host/services/desktop-api.ts binds it to the window). A method is:
//
// - a plain function: the UI gets a function returning a promise of its result;
// - `fromWindow(fn)`: the same, with the calling window (`caller.sender`) as `fn`'s first argument;
// - `notify(fn)` / `notifyFromWindow(fn)`: fire and forget, the UI's call returns nothing;
// - `syncCall(fn)`: the UI gets the result itself, not a promise;
// - `subscribe(event)`: the UI gets `on…(listener)`, returning its unsubscribe.
//
// Arguments and results cross as structured clones, and a failure reaches the UI as a plain Error
// with the message (and `code`, when it has one).

import type { WebContents } from "../../host/platform/web-contents.ts";
import type { PayloadArgs, UiEvent } from "../../host/platform/ui-events.ts";

/** The window whose UI made a call. */
export type Caller = { readonly sender: WebContents };

export type MethodKind = "invoke" | "send" | "sync" | "event";

export class ApiMethod<K extends MethodKind, A extends unknown[], R> {
  declare readonly types: { kind: K; args: A; result: R };
  constructor(
    readonly kind: K,
    readonly withCaller: boolean,
    readonly fn: ((...args: any[]) => unknown) | null,
    readonly event: UiEvent<any> | null = null,
  ) {}
}

export const fromWindow = <A extends unknown[], R>(fn: (caller: Caller, ...args: A) => R) =>
  new ApiMethod<"invoke", A, R>("invoke", true, fn);

export const notify = <A extends unknown[]>(fn: (...args: A) => unknown) =>
  new ApiMethod<"send", A, void>("send", false, fn);

export const notifyFromWindow = <A extends unknown[]>(fn: (caller: Caller, ...args: A) => unknown) =>
  new ApiMethod<"send", A, void>("send", true, fn);

export const syncCall = <A extends unknown[], R>(fn: (...args: A) => R) =>
  new ApiMethod<"sync", A, R>("sync", false, fn);

export const subscribe = <P>(event: UiEvent<P>) =>
  new ApiMethod<"event", PayloadArgs<P>, void>("event", false, null, event);

/** What the UI gets for a module member. */
export type UiFacing<M> =
  M extends ApiMethod<infer K, infer A, infer R>
    ? K extends "send"
      ? (...args: A) => void
      : K extends "sync"
        ? (...args: A) => R
        : K extends "event"
          ? (listener: (...payload: A) => void) => () => void
          : (...args: A) => Promise<Awaited<R>>
    : M extends (...args: infer A) => infer R
      ? (...args: A) => Promise<Awaited<R>>
      : M extends object
        ? { [Key in keyof M]: UiFacing<M[Key]> }
        : M;

type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (i: infer I) => void ? I : never;

/** Every module's namespaces, merged: a namespace several modules add to has all their methods. */
export type MergedModules<Modules> = UnionToIntersection<Modules[keyof Modules]>;

/** Merges the modules' namespaces; one method name added twice to a namespace is a mistake. */
export function mergeModules<Modules extends Record<string, Record<string, Record<string, unknown>>>>(
  modules: Modules,
): MergedModules<Modules> {
  const merged: Record<string, Record<string, unknown>> = {};
  for (const [moduleName, namespaces] of Object.entries(modules)) {
    for (const [namespace, methods] of Object.entries(namespaces)) {
      const target = (merged[namespace] ??= {});
      for (const [name, method] of Object.entries(methods)) {
        if (name in target) throw new Error(`${moduleName} adds ${namespace}.${name}, which another module already has`);
        target[name] = method;
      }
    }
  }
  return merged as MergedModules<Modules>;
}
