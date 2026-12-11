import { statSync } from "node:fs";
import { stat } from "node:fs/promises";

export const statSignature = async (path: string): Promise<string | null> => {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.mtimeNs}:${s.ctimeNs}:${s.size}:${s.ino}`;
  } catch {
    return null;
  }
};

export const statSignatureSync = (path: string): string | null => {
  try {
    const s = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!s) return null;
    return `${s.mtimeNs}:${s.ctimeNs}:${s.size}:${s.ino}`;
  } catch {
    return null;
  }
};
