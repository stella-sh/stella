import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";

const LANDING_SEGMENTS = ["browser", "downloads-partial"] as const;
let moving = false;
/** With names that start with a dot: until a download has its name, Chrome's temporary file has such a one on Mac and Linux. */
const UNFINISHED = /\.crdownload$|^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$|^\./i;

/**
 * A newer Stella has Chrome save in a folder of Stella's and moves whole files on from there. After going back to this
 * one nothing would, so right before Chrome starts its settings lose that folder, and what is whole in it goes to
 * Downloads. A folder the person chose stays.
 */
export const leaveLandingFolder = (profileDir: string, stellaDataDir: string, downloadsDir: string) => {
  const file = path.join(profileDir, "Default", "Preferences");
  try {
    const preferences = JSON.parse(readFileSync(file, "utf8")) as { download?: Record<string, unknown> };
    const saved = preferences.download?.default_directory;
    if (typeof saved === "string" && path.normalize(saved).endsWith(path.join(path.sep, ...LANDING_SEGMENTS))) {
      delete preferences.download!.default_directory;
      const next = `${file}.stella`;
      const handle = openSync(next, "w", 0o600);
      try {
        writeFileSync(handle, JSON.stringify(preferences));
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
      renameSync(next, file);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("[in-app-browser] download folder not reset:", error);
  }

  const landing = path.join(stellaDataDir, ...LANDING_SEGMENTS);
  if (!existsSync(landing)) return;
  const whole: string[] = [];
  for (const name of readdirSync(landing)) {
    if (!UNFINISHED.test(name)) whole.push(name);
    else {
      const file = path.join(landing, name);
      try {
        // Names a copy to another drive that was cut off.
        const copy = name.startsWith(".copy-") ? readFileSync(file, "utf8") : "";
        if (copy.endsWith(".stella-copy")) rmSync(copy, { force: true });
        rmSync(file, { force: true });
      } catch {}
    }  }
  if (moving) return;
  moving = true;
  // What can't be moved now is tried again at Chrome's next start.
  void moveAll(landing, whole, downloadsDir)
    .catch((error) => console.error("[in-app-browser] downloads not moved:", error))
    .finally(() => {
      moving = false;
    });
};

/** `rename` and a copy both keep the system's mark for files from the internet. */
const moveAll = async (landing: string, names: string[], downloadsDir: string) => {
  await mkdir(downloadsDir, { recursive: true });
  for (const name of names) {
    const from = path.join(landing, name);
    const { name: stem, ext } = path.parse(name);
    let to = path.join(downloadsDir, name);
    for (let index = 1; existsSync(to); index += 1) to = path.join(downloadsDir, `${stem} (${index})${ext}`);
    try {
      await rename(from, to).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EXDEV") throw error;
        // On another drive, under its own name only once it is whole.
        const copy = `${to}.stella-copy`;
        await copyFile(from, copy);
        await rename(copy, to);
        await rm(from, { force: true });
      });
    } catch (error) {
      console.error("[in-app-browser] a download not moved:", error);
    }
  }
};
