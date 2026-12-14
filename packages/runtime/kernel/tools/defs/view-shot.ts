import fs from "node:fs/promises";
import path from "node:path";
import { requestViewShot, viewKey, type ViewShotDraft } from "@stella/views/files";
import { viewShotAltText, viewShotNote, type ViewShot } from "@stella/views/shot";
import { TOOL_RESULT_AUTHORIZED_IMAGES, type AuthorizedToolImage, type ToolResult } from "../types.js";

export type ViewShotOutcome = { shot: ViewShot; path?: string } | { missing: string };

const SHOT_WAIT_MS = 9_000;
const KEEP_SHOTS = 40;

export const viewShotsDir = (stellaDataDir: string): string => path.join(stellaDataDir, "state", "view-shots");

async function prune(dir: string): Promise<void> {
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(".jpg"));
  if (names.length <= KEEP_SHOTS) return;
  const dated = await Promise.all(names.map(async (name) => ({ name, at: (await fs.stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? 0 })));
  dated.sort((a, b) => b.at - a.at);
  await Promise.all(dated.slice(KEEP_SHOTS).map(({ name }) => fs.rm(path.join(dir, name), { force: true })));
}

export async function shootViewHere(stellaDataDir: string, filePath: string, source: string, kind?: "app" | "view", draft?: ViewShotDraft): Promise<ViewShotOutcome> {
  const dir = viewShotsDir(stellaDataDir);
  await fs.mkdir(dir, { recursive: true });
  const out = path.join(dir, draft ? `draft-${crypto.randomUUID()}.jpg` : `${viewKey(filePath)}-${Date.now().toString(36)}.jpg`);
  const answer = await requestViewShot(stellaDataDir, filePath, source, out, SHOT_WAIT_MS, kind, draft);
  void prune(dir).catch(() => undefined);
  if (!answer) return { missing: `Stella didn't draw it within ${SHOT_WAIT_MS / 1000} s` };
  if (!answer.ok) return { missing: answer.error };
  if (answer.out !== out) return { missing: "unexpected picture path" };
  const image = await fs.readFile(out).catch(() => null);
  if (!image) return { missing: "its picture couldn't be read" };
  return {
    shot: {
      image: new Uint8Array(image.buffer, image.byteOffset, image.byteLength),
      mimeType: answer.mimeType,
      pixelWidth: answer.pixelWidth,
      pixelHeight: answer.pixelHeight,
      contentHeight: answer.contentHeight,
      dark: answer.dark,
      problem: answer.problem,
      alt: answer.alt,
    },
    path: answer.out,
  };
}

export async function keepViewShot(stellaDataDir: string, filePath: string, shot: ViewShot): Promise<string> {
  const dir = viewShotsDir(stellaDataDir);
  await fs.mkdir(dir, { recursive: true });
  const out = path.join(dir, `${viewKey(filePath)}-${Date.now().toString(36)}.jpg`);
  await fs.writeFile(out, shot.image);
  void prune(dir).catch(() => undefined);
  return out;
}

export const viewShotImage = (shot: ViewShot, sourcePath: string): AuthorizedToolImage => ({
  data: shot.image,
  mimeType: shot.mimeType,
  sourcePath,
  alt: viewShotAltText(shot.alt),
});

export const viewShotText = (outcome: ViewShotOutcome | null): string =>
  !outcome ? "" : "shot" in outcome ? `\n${viewShotNote(outcome.shot).trim()}` : `\n(No picture of it this time: ${outcome.missing}.)`;

export const withViewShot = <T extends ToolResult>(result: T, image: AuthorizedToolImage | null): T =>
  image ? Object.assign(result, { [TOOL_RESULT_AUTHORIZED_IMAGES]: [image] }) : result;
