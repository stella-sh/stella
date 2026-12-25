import { promises as fs } from "node:fs";
import path from "node:path";
import type { ChatContext, ShowCaptureAttachment } from "@stella/contracts";
import { registerHibernateHold } from "@stella/node-shared/shared/hibernate-holds";

export type ComposerAttachments = Pick<
  ChatContext,
  "regionScreenshots" | "files" | "pastedTexts" | "showCaptures"
>;

const FILE_NAME = "composer-attachments.json";
const WRITE_DELAY_MS = 300;
const MAX_BYTES = 32 * 1024 * 1024;

export const composerAttachmentsOf = (context: ChatContext | null): ComposerAttachments | null => {
  if (!context) return null;
  const { regionScreenshots, files, pastedTexts } = context;
  const showCaptures = context.showCaptures?.filter((capture) => capture.status === "ready");
  if (!regionScreenshots?.length && !files?.length && !pastedTexts?.length && !showCaptures?.length) {
    return null;
  }
  return {
    regionScreenshots: regionScreenshots ?? [],
    files: files ?? [],
    pastedTexts: pastedTexts ?? [],
    ...(showCaptures?.length ? { showCaptures } : {}),
  };
};

const sameShowCaptures = (
  a: readonly ShowCaptureAttachment[] | undefined,
  b: readonly ShowCaptureAttachment[] | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left === right) continue;
    if (
      left.id !== right.id ||
      left.status !== right.status ||
      left.saveVideoToDrive !== right.saveVideoToDrive ||
      left.durationMs !== right.durationMs ||
      left.said !== right.said ||
      left.error !== right.error ||
      left.contactSheet?.previewUrl !== right.contactSheet?.previewUrl ||
      left.video?.path !== right.video?.path
    ) {
      return false;
    }
  }
  return true;
};

const sameAttachments = (a: ComposerAttachments | null, b: ComposerAttachments | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.regionScreenshots === b.regionScreenshots &&
    a.files === b.files &&
    a.pastedTexts === b.pastedTexts &&
    sameShowCaptures(a.showCaptures, b.showCaptures));

const compactForDisk = (attachments: ComposerAttachments): ComposerAttachments => {
  const shots = attachments.regionScreenshots;
  if (!shots || shots.length === 0) return attachments;
  let changed = false;
  const compacted = shots.map((shot) => {
    if (shot.previewUrl && shot.previewUrl === shot.dataUrl) {
      changed = true;
      const { previewUrl: _dup, ...rest } = shot;
      return rest;
    }
    return shot;
  });
  return changed ? { ...attachments, regionScreenshots: compacted } : attachments;
};

export const createComposerAttachmentsStore = (dataDir: string, log: (message: string) => void) => {
  const file = path.join(dataDir, FILE_NAME);
  let written: ComposerAttachments | null = null;
  let wanted: ComposerAttachments | null = null;
  let timer: NodeJS.Timeout | null = null;
  let writing: Promise<void> = Promise.resolve();
  let inFlight = 0;
  registerHibernateHold({
    key: "composer-attachments",
    blocker: () => (timer !== null || inFlight > 0 ? "attachments not saved yet" : null),
  });

  const write = async (attachments: ComposerAttachments | null) => {
    const body = attachments ? JSON.stringify(compactForDisk(attachments)) : null;
    if (body === null || body.length > MAX_BYTES) {
      await fs.rm(file, { force: true });
      return;
    }
    const staging = `${file}.${process.pid}.tmp`;
    await fs.writeFile(staging, body, { mode: 0o600 });
    await fs.rename(staging, file);
  };

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (sameAttachments(wanted, written)) return writing;
    const next = wanted;
    written = next;
    inFlight += 1;
    writing = writing
      .then(() => write(next))
      .catch((error: unknown) => log(`composer attachments not saved: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        inFlight -= 1;
      });
    return writing;
  };

  return {
    async read(): Promise<ComposerAttachments | null> {
      try {
        const kept = composerAttachmentsOf(JSON.parse(await fs.readFile(file, "utf8")) as ChatContext);
        written = kept;
        wanted = kept;
        return kept;
      } catch (error) {
        // A damaged file holds nothing that could still be read.
        if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
        throw error;
      }
    },
    keep(context: ChatContext | null) {
      const next = composerAttachmentsOf(context);
      wanted = sameAttachments(next, wanted) ? wanted : next;
      timer ??= setTimeout(() => void flush(), WRITE_DELAY_MS);
    },
    flush,
  };
};
