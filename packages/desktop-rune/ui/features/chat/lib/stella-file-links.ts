import type { DisplayPayload } from "@stella/contracts/desktop/display-payload";
import {
  basenameOf,
  extensionOf,
} from "@/features/workspace-display/path-to-viewer";
import { buildPayloadFromBarePath } from "./derive-turn-resource";

export const displayPayloadForStellaFile = (
  filePath: string,
  createdAt: number,
): DisplayPayload | null => {
  const ext = extensionOf(filePath);
  if (ext === "html" || ext === "htm") {
    const fromOutputs = buildPayloadFromBarePath(filePath, createdAt);
    if (fromOutputs?.kind === "canvas-html") return fromOutputs;
    return {
      kind: "canvas-html",
      filePath,
      title: basenameOf(filePath),
      createdAt,
    };
  }
  const payload = buildPayloadFromBarePath(filePath, createdAt);

  return payload && payload.kind !== "source-diff" ? payload : null;
};
