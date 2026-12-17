// The screen kept on while something the person is watching needs it (the app's KeepAwake:
// ios/StellaRune/KeepAwake.swift, android KeepAwake.kt). Each reason is held on its own and the
// app lets the screen sleep once none is; realtime voice and dictation hold theirs natively.

import { isPhoneApp, phonePost } from "./app";

const held = new Set<string>();

export function setKeepAwake(reason: string, on: boolean): void {
  if (!isPhoneApp() || held.has(reason) === on) return;
  if (on) held.add(reason);
  else held.delete(reason);
  phonePost({ cmd: "keepAwake", reason, on });
}