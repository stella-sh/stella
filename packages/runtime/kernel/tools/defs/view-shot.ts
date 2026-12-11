// The `view` tool's picture of the view it just saved: on a desktop that draws views, this
// computer's views host draws the first screen in a hidden window (desktop-rune ui/views/ViewShots.tsx);
// a cloud task asks its turn broker, which draws it with the shared-view page in the cloud browser.
// Either way the picture rides in the tool result, so the model sees what the user will see.
import fs from "node:fs/promises";
import path from "node:path";
import { requestViewShot, viewKey } from "@stella/views/files";
import { viewShotAltText, viewShotNote, type ViewShot } from "@stella/views/shot";
import { TOOL_RESULT_AUTHORIZED_IMAGES, type AuthorizedToolImage, type ToolResult } from "../types.js";

/** A picture, or why there is none (said in the result, so the model knows not to expect one). */
export type ViewShotOutcome = { shot: ViewShot; /** Where it is on disk, when it is. */ path?: string } | { missing: string };

/** How long the tool waits for the host to draw, settle and capture the view. */
const SHOT_WAIT_MS = 9_000;
/** Pictures kept on disk (a `code` cell attaches them by path after the call); older ones go. */
const KEEP_SHOTS = 40;

export const viewShotsDir = (stellaDataDir: string): string => path.join(stellaDataDir, "state", "view-shots");

/** Keeps the newest pictures; the rest are removed. */
async function prune(dir: string): Promise<void> {
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(".jpg"));
  if (names.length <= KEEP_SHOTS) return;
  const dated = await Promise.all(names.map(async (name) => ({ name, at: (await fs.stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? 0 })));
  dated.sort((a, b) => b.at - a.at);
  await Promise.all(dated.slice(KEEP_SHOTS).map(({ name }) => fs.rm(path.join(dir, name), { force: true })));
}

/** A picture of the view at `filePath` running `source`, from this computer's views host. */
export async function shootViewHere(stellaDataDir: string, filePath: string, source: string): Promise<ViewShotOutcome> {
  const dir = viewShotsDir(stellaDataDir);
  await fs.mkdir(dir, { recursive: true });
  const out = path.join(dir, `${viewKey(filePath)}-${Date.now().toString(36)}.jpg`);
  const answer = await requestViewShot(stellaDataDir, filePath, source, out, SHOT_WAIT_MS);
  void prune(dir).catch(() => undefined);
  if (!answer) return { missing: `Stella didn't draw it within ${SHOT_WAIT_MS / 1000} s` };
  if (!answer.ok) return { missing: answer.error };
  const image = await fs.readFile(answer.out).catch(() => null);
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

/** Where a picture that came from elsewhere (the cloud) is kept, so a `code` cell can attach it by path. */
export async function keepViewShot(stellaDataDir: string, filePath: string, shot: ViewShot): Promise<string> {
  const dir = viewShotsDir(stellaDataDir);
  await fs.mkdir(dir, { recursive: true });
  const out = path.join(dir, `${viewKey(filePath)}-${Date.now().toString(36)}.jpg`);
  await fs.writeFile(out, shot.image);
  void prune(dir).catch(() => undefined);
  return out;
}

/** The picture as the tool result's image (with its text for a model that can't see pictures). */
export const viewShotImage = (shot: ViewShot, sourcePath: string): AuthorizedToolImage => ({
  data: shot.image,
  mimeType: shot.mimeType,
  sourcePath,
  alt: viewShotAltText(shot.alt),
});

/** What the result says about the picture, or why there is none. */
export const viewShotText = (outcome: ViewShotOutcome | null): string =>
  !outcome ? "" : "shot" in outcome ? `\n${viewShotNote(outcome.shot).trim()}` : `\n(No picture of it this time: ${outcome.missing}.)`;

/** Attaches the picture to a tool result. */
export const withViewShot = <T extends ToolResult>(result: T, image: AuthorizedToolImage | null): T =>
  image ? Object.assign(result, { [TOOL_RESULT_AUTHORIZED_IMAGES]: [image] }) : result;
