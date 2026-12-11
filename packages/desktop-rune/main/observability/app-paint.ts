import type { WebContents } from "../../host/platform/index.ts";
import { currentHostScope } from "../../host/kernel/host-scope.ts";

const listeners = new Map<WebContents, Array<() => void>>();
let disposeRegistered = false;

export const noteAppPainted = (contents: WebContents): void => {
  const pending = listeners.get(contents);
  if (!pending) return;
  listeners.delete(contents);
  for (const listener of pending) listener();
};

export const onceAppPainted = (contents: WebContents, listener: () => void): void => {
  if (!disposeRegistered) {
    disposeRegistered = true;
    currentHostScope()?.onDispose(() => { listeners.clear(); });
  }
  listeners.set(contents, [...(listeners.get(contents) ?? []), listener]);
};

let markStartupPainted: () => void = () => undefined;
export const startupAppPainted = new Promise<void>((resolve) => {
  markStartupPainted = resolve;
});
export const noteStartupAppPainted = (): void => markStartupPainted();
