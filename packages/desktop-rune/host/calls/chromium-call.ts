// Placeholder: the call page's Linux host (headless Chromium + screencast) is being written by the
// call-page helper, which owns this file and replaces it whole.
import type { ToCallPage } from "./protocol";

export type ChromiumCallCallbacks = { source(): Promise<string>; message(data: unknown): void; failed(error: string): void };

export class ChromiumCallHost {
  constructor(private readonly callbacks: ChromiumCallCallbacks) {}
  start() {
    this.callbacks.failed("Calls on Linux aren't built yet.");
  }
  stop() {}
  post(_message: ToCallPage): Promise<void> {
    return Promise.reject(new Error("Calls on Linux aren't built yet."));
  }
  setStage(_stage: { w: number; h: number; scale: number; visible: boolean }) {}
  onFrame(_cb: (jpegBase64: string, w: number, h: number) => void) {}
  click(_x: number, _y: number) {}
  stats() {
    return {};
  }
}
