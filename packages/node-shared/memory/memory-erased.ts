import { promises as fs } from "node:fs";
import path from "node:path";

/** When this computer's Memory was last erased, kept outside `memories/` so it never syncs as a memory file. */
export const MEMORY_ERASED_RELATIVE_PATH = "state/memory-erased.json";

export const readMemoryErasedAt = async (stellaHome: string): Promise<number | undefined> => {
  try {
    const value = JSON.parse(await fs.readFile(path.join(stellaHome, ...MEMORY_ERASED_RELATIVE_PATH.split("/")), "utf8")) as {
      erasedAt?: unknown;
    };
    return typeof value.erasedAt === "number" && Number.isFinite(value.erasedAt) ? value.erasedAt : undefined;
  } catch {
    return undefined;
  }
};

export const writeMemoryErasedAt = async (stellaHome: string, erasedAt: number): Promise<void> => {
  const file = path.join(stellaHome, ...MEMORY_ERASED_RELATIVE_PATH.split("/"));
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify({ erasedAt })}\n`);
  await fs.rename(temp, file);
};