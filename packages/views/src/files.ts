import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export { VIEW_FILE_RE, conversationViewRelPath, isViewPath, viewDataPath, viewIdentityFromPath, viewKey, viewSourceHash, viewTitle } from "./paths";
import { conversationViewRelPath, viewKey, viewSourceHash } from "./paths";
import { VIEW_CLOCK_SKEW_MS } from "./conversation";

/** The uid on POSIX: Bun's `userInfo().username` follows `$USER`, which a host's child processes may not have. */
const user = (() => {
  const uid = process.getuid?.();
  if (typeof uid === "number" && uid >= 0) return String(uid);
  try {
    return userInfo().username.replace(/[^\w.-]+/gu, "_") || "user";
  } catch {
    return "user";
  }
})();

export const viewStatusPath = (filePath: string): string => join(tmpdir(), `stella-views-${user}`, `${viewKey(filePath)}.json`);

export type ViewStatusFile = {
  filePath: string;
  source: string;
  status: "loading" | "running" | "failed" | "stopped";
  problem: { phase: string; message: string; line?: number; column?: number } | null;
  shown?: boolean;
  renderMs: number | null;
  waiting?: string;
  at: number;
};

export const readViewStatus = async (filePath: string): Promise<ViewStatusFile | null> => {
  try {
    return JSON.parse(await readFile(viewStatusPath(filePath), "utf8")) as ViewStatusFile;
  } catch {
    return null;
  }
};

export const viewHostMarkerPath = (dataDir: string): string => join(tmpdir(), `stella-views-${user}`, `host-${viewKey(dataDir)}.json`);
export type ViewHostMarker = { pid: number; dataDir: string; at: number };

export async function liveViewHost(dataDir: string): Promise<boolean> {
  try {
    const marker = JSON.parse(await readFile(viewHostMarkerPath(dataDir), "utf8")) as ViewHostMarker;
    if (marker.dataDir !== dataDir) return false;
    process.kill(marker.pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive, someone else's.
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

export async function awaitViewStatus(filePath: string, source: string, waitMs: number, options: { appear?: boolean } = {}): Promise<ViewStatusFile | null> {
  if (!options.appear && !(await readViewStatus(filePath))) return null;
  const want = viewSourceHash(source);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const status = await readViewStatus(filePath);
    if (status?.source === want && status.status !== "loading") return status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

export const viewShotDir = (dataDir: string): string => join(tmpdir(), `stella-views-${user}`, `shots-${viewKey(dataDir)}`);

export type ViewShotDraft = { title: string; data?: unknown };
export const viewShotDraftKey = (id: string): string => `draft-shot:${id}`;

export type ViewShotRequest = {
  draft?: ViewShotDraft & { source: string };
  kind?: "app" | "view";
  id: string;
  filePath: string;
  source: string;
  out: string;
  at: number;
};

export type ViewShotAnswer =
  | {
      id: string;
      ok: true;
      out: string;
      mimeType: "image/jpeg" | "image/png";
      pixelWidth: number;
      pixelHeight: number;
      contentHeight: number | null;
      dark: boolean;
      problem: { phase: string; message: string; line?: number } | null;
      alt: string;
    }
  | { id: string; ok: false; error: string };

export const viewShotRequestPath = (dataDir: string, id: string): string => join(viewShotDir(dataDir), `${id}.req.json`);
export const viewShotAnswerPath = (dataDir: string, id: string): string => join(viewShotDir(dataDir), `${id}.res.json`);

export async function requestViewShot(dataDir: string, filePath: string, source: string, out: string, waitMs: number, kind?: "app" | "view", draft?: ViewShotDraft): Promise<ViewShotAnswer | null> {
  const id = `${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const request: ViewShotRequest = {
    id, filePath: draft ? viewShotDraftKey(id) : filePath, kind, source: viewSourceHash(source), out, at: Date.now(),
    ...(draft ? { draft: { title: draft.title, data: draft.data, source } } : {}),
  };
  const requestPath = viewShotRequestPath(dataDir, id);
  const answerPath = viewShotAnswerPath(dataDir, id);
  await mkdir(viewShotDir(dataDir), { recursive: true, mode: 0o700 });
  await writeAtomic(requestPath, JSON.stringify(request));
  const deadline = Date.now() + waitMs;
  try {
    while (Date.now() < deadline) {
      try {
        const answer = JSON.parse(await readFile(answerPath, "utf8")) as ViewShotAnswer;
        if (answer?.id === id) return answer;
      } catch {
        // Not answered yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return null;
  } finally {
    await Promise.all([rm(requestPath, { force: true }), rm(answerPath, { force: true })]).catch(() => undefined);
  }
}

export const answerViewShot = (dataDir: string, answer: ViewShotAnswer): Promise<void> => writeAtomic(viewShotAnswerPath(dataDir, answer.id), JSON.stringify(answer));

export const viewIdentityIndexPath = (dataDir: string): string => join(dataDir, "views", "identity.json");
export type ViewIdentityIndex = { byPath: Record<string, string>; bySource: Record<string, string> };

export async function viewFilePathFor(dataDir: string, conversationId: string | null | undefined, slug: string): Promise<string> {
  const flat = join(dataDir, "outputs", "views", `${slug}.view.tsx`);
  const id = conversationId?.trim();
  if (!id) return flat;
  try {
    const index = JSON.parse(await readFile(viewIdentityIndexPath(dataDir), "utf8")) as Partial<ViewIdentityIndex>;
    if (index.byPath?.[flat] === `${id}/${slug}`) return flat;
  } catch {
    // No views opened here yet.
  }
  return join(dataDir, ...conversationViewRelPath(id, slug).split("/"));
}

export type ViewRestoreMark = {
  filePath: string;
  createdAt: number;
  restoredFrom: number;
  source: string;
  told: string[];
};

export const viewRestoreMarkPath = (dataDir: string, filePath: string): string => join(dataDir, "views", "restores", `${viewKey(filePath)}.json`);

export const readViewRestoreMark = async (dataDir: string, filePath: string): Promise<ViewRestoreMark | null> => {
  try {
    const mark = JSON.parse(await readFile(viewRestoreMarkPath(dataDir, filePath), "utf8")) as ViewRestoreMark;
    return mark && mark.filePath === filePath && typeof mark.createdAt === "number" ? { ...mark, told: Array.isArray(mark.told) ? mark.told : [] } : null;
  } catch {
    return null;
  }
};

const writeAtomic = async (file: string, text: string) => {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    await writeFile(tmp, text, "utf8");
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
};

export const writeViewRestoreMark = (dataDir: string, mark: ViewRestoreMark): Promise<void> => writeAtomic(viewRestoreMarkPath(dataDir, mark.filePath), JSON.stringify(mark));

export async function tellViewRestore(dataDir: string, filePath: string, createdAt: number, who: string): Promise<void> {
  const mark = await readViewRestoreMark(dataDir, filePath);
  if (!mark || mark.createdAt !== createdAt || mark.told.includes(who)) return;
  await writeViewRestoreMark(dataDir, { ...mark, told: [...mark.told, who] });
}

export async function applyViewRestore(
  dataDir: string,
  restore: { filePath: string; source: string; createdAt: number; restoredFrom: number; told?: string },
): Promise<"written" | "current" | "newer" | "missing"> {
  const { filePath, source, createdAt, restoredFrom } = restore;
  if (!isAbsolute(filePath)) return "missing";
  let current: string;
  let modifiedAt: number;
  try {
    [current, modifiedAt] = await Promise.all([readFile(filePath, "utf8"), stat(filePath).then((s) => s.mtimeMs)]);
  } catch {
    return "missing";
  }
  const mark = await readViewRestoreMark(dataDir, filePath);
  const told = restore.told ? [restore.told] : [];
  if (mark?.createdAt === createdAt) {
    if (restore.told) await tellViewRestore(dataDir, filePath, createdAt, restore.told);
    return "current";
  }
  const markAt = mark && mark.createdAt <= Date.now() + VIEW_CLOCK_SKEW_MS ? mark.createdAt : null;
  if ((markAt !== null && markAt > createdAt) || modifiedAt > createdAt) return "newer";
  const next: ViewRestoreMark = { filePath, createdAt, restoredFrom, source: viewSourceHash(source), told };
  if (current !== source) await writeAtomic(filePath, source);
  await writeViewRestoreMark(dataDir, next);
  return current === source ? "current" : "written";
}
