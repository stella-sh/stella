import type { WebContents } from "../../host/platform/web-contents.ts";
import type { PayloadArgs, UiEvent } from "../../host/platform/ui-events.ts";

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

// A sync call from a window: the window learns whether the write was taken (it throws when it wasn't).
export const syncCallFromWindow = <A extends unknown[], R>(fn: (caller: Caller, ...args: A) => R) =>
  new ApiMethod<"sync", A, R>("sync", true, fn);

export const subscribe = <P>(event: UiEvent<P>) =>
  new ApiMethod<"event", PayloadArgs<P>, void>("event", false, null, event);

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

export type MergedModules<Modules> = UnionToIntersection<Modules[keyof Modules]>;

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
