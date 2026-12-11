import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  attachmentContentType,
  extensionForContentType,
} from "@stella/contracts/attachment-content-type";
import type { RemoteTurnFile } from "@stella/contracts/remote-conversations";
import type { SendMessageArgs } from "@/features/chat/streaming/chat-types";
import { translateNow } from "@/shared/i18n";

const STAGING_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const stagingRoot = () =>
  join(process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella"), "state", "remote-send-files");

const pruneStaging = async (root: string): Promise<void> => {
  const cutoff = Date.now() - STAGING_KEEP_MS;
  const entries = await readdir(root).catch(() => [] as string[]);
  await Promise.all(
    entries.map(async (entry) => {
      const folder = join(root, entry);
      const info = await stat(folder).catch(() => null);
      if (info && info.mtimeMs < cutoff) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }),
  );
};

const DATA_URL = /^data:([^;,]+)?(;base64)?,(.*)$/s;

const stagePaste = async (folder: string, dataUrl: string, index: number): Promise<RemoteTurnFile> => {
  const match = DATA_URL.exec(dataUrl);
  if (!match) throw new Error(translateNow("cloudPlacement.send.pastedImageEmpty"));
  const bytes = match[2]
    ? Buffer.from(match[3] ?? "", "base64")
    : Buffer.from(decodeURIComponent(match[3] ?? ""), "utf8");
  if (bytes.byteLength === 0) throw new Error(translateNow("cloudPlacement.send.pastedImageEmpty"));
  const mimeType = attachmentContentType({ declared: match[1], bytes: bytes.subarray(0, 16) });
  const name = `pasted-image-${index + 1}${extensionForContentType(mimeType)}`;
  const path = join(folder, name);
  await writeFile(path, bytes, { mode: 0o600 });
  return { path, name, mimeType };
};

export const remoteTurnFiles = async (args: SendMessageArgs): Promise<RemoteTurnFile[]> => {
  const files: RemoteTurnFile[] = [];
  for (const file of args.chatContext?.files ?? []) {
    if (file.path) files.push({ path: file.path, name: file.name, mimeType: file.mimeType });
  }
  const shots = args.chatContext?.regionScreenshots ?? [];
  let folder: string | null = null;
  for (const [index, shot] of shots.entries()) {
    if (shot.filePath) {
      const name = basename(shot.filePath) || `screenshot-${index + 1}.png`;
      files.push({ path: shot.filePath, name, mimeType: attachmentContentType({ name }) });
      continue;
    }
    if (!folder) {
      const root = stagingRoot();
      await pruneStaging(root);
      folder = join(root, randomUUID());
      await mkdir(folder, { recursive: true, mode: 0o700 });
    }
    files.push(await stagePaste(folder, shot.dataUrl, index));
  }
  return files;
};
