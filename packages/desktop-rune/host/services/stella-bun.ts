import { existsSync } from "node:fs";
import { pinnedBunPath, pinnedBunVersion } from "../../../node-shared/shared/bun-executable";

export { launcherRoot, pinnedBunPath, pinnedBunVersion } from "../../../node-shared/shared/bun-executable";

const runningPinned = (version: string) => typeof Bun !== "undefined" && Bun.version === version;

export const stellaBun = (): string => {
  const version = pinnedBunVersion();
  const explicit = process.env.STELLA_RUNE_BUN?.trim();
  if (explicit) return explicit;
  const pinned = pinnedBunPath(version);
  if (existsSync(pinned)) return pinned;
  if (runningPinned(version)) return process.execPath;
  throw new Error(
    `Stella's Bun ${version} is not installed at ${pinned}, and this is Bun ${typeof Bun === "undefined" ? "(none)" : Bun.version} (${process.execPath}). ` +
      `Install it by running Stella's launcher once, or point STELLA_RUNE_BUN at a Bun ${version} binary.`,
  );
};

export const requirePinnedBun = (entry: string) => {
  if (process.env.STELLA_RUNE_ANY_BUN === "1") return;
  let version: string;
  try {
    version = pinnedBunVersion();
  } catch (error) {
    console.error(`[${entry}] cannot read Stella's pinned Bun version: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (runningPinned(version)) return;
  console.error(
    `[${entry}] The Rune host needs Stella's Bun ${version}, but it was started with Bun ${typeof Bun === "undefined" ? "(none)" : Bun.version} at ${process.execPath}. ` +
      `Start it with ${pinnedBunPath(version)} (set STELLA_RUNE_BUN for the engine), or set STELLA_RUNE_ANY_BUN=1 to try anyway.`,
  );
  process.exit(78);
};

if (import.meta.main) {
  try {
    console.log(stellaBun());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
