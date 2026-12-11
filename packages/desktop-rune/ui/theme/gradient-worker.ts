import { renderGradientFile, type GradientReply, type GradientRequest } from "./gradient-file";

declare const self: Worker;

self.onmessage = async (e: MessageEvent<GradientRequest>) => {
  try {
    self.postMessage((await renderGradientFile(e.data)) satisfies GradientReply);
  } catch (err) {
    self.postMessage({
      id: e.data.id,
      path: "",
      width: 0,
      height: 0,
      error: err instanceof Error ? err.message : String(err),
    } satisfies GradientReply);
  }
};
