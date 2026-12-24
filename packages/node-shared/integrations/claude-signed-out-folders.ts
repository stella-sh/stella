import fs from "node:fs";
import path from "node:path";

const MARK_FILE = "stella-signed-out.json";

/**
 * Notes that Stella signed out of this Claude account folder. A folder like that is no longer an account here, but it
 * stays: it may hold sessions that aren't anywhere else. The next folder of the same account takes them over.
 */
export const markClaudeFolderSignedOut = (dir: string, email: string | undefined): void =>
  fs.writeFileSync(path.join(dir, MARK_FILE), `${JSON.stringify(email ? { email } : {})}\n`, { mode: 0o600 });

export const isClaudeFolderSignedOut = (dir: string): boolean => fs.existsSync(path.join(dir, MARK_FILE));

/** The signed-out folders of this account beside `dir`, newest first: of a session in two of them, the newer one counts. */
export const signedOutClaudeFoldersBeside = (dir: string, email: string): string[] => {
  const wanted = email.trim().toLowerCase();
  const parent = path.dirname(dir);
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return [];
  }
  return names
    .map((name) => path.join(parent, name))
    .filter((folder) => {
      if (folder === dir) return false;
      try {
        const mark = JSON.parse(fs.readFileSync(path.join(folder, MARK_FILE), "utf8")) as { email?: unknown };
        return typeof mark.email === "string" && mark.email.trim().toLowerCase() === wanted;
      } catch {
        return false;
      }
    })
    .map((folder) => ({ folder, made: fs.statSync(folder).birthtimeMs }))
    .sort((a, b) => b.made - a.made)
    .map(({ folder }) => folder);
};