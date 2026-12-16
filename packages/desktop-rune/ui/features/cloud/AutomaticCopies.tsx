import { useEffect, useMemo, useState } from "react";
import type { BackendClient } from "@stella/contracts/backend/client";
import { DRIVE_FOLDER_TRASH_MAX_BYTES, DRIVE_FOLDER_TRASH_MAX_FILES, type DriveExpectedFile, type DriveFile } from "@stella/contracts/backend/drive";
import { formatByteSize } from "@stella/contracts/chat-evidence-naming";
import { EVIDENCE_THUMBNAIL_DRIVE_ROOT, evidenceThumbnailDrivePath } from "@stella/contracts/chat-evidence-thumbnails";
import { HIDDEN_DEVICE_FILES_DRIVE_FOLDER } from "@stella/contracts/device-files";
import { accountBoundClient, readBackendAccountOwner } from "@/platform/backend/backend-client";
import { useBackendAccountEpoch, useBackendValue } from "@/platform/backend/use-backend-view";
import { useT, useTPlural } from "@/shared/i18n";
import { Button, ConfirmDialog, IconButton, Icons, showToast } from "@/kit";
import { fontSize, look, useTokens } from "@/theme";
import { DisplayTabIcon } from "../workspace-display/icons";
import { kindForPath } from "../workspace-display/path-to-viewer";

const prefix = `${HIDDEN_DEVICE_FILES_DRIVE_FOLDER}/`;
const peek = { prefix, limit: 1 };
export const useHasAutomaticCopies = (ready: boolean): boolean =>
  Boolean(useBackendValue("drive.files", ready ? peek : "skip")?.length);

// Only count the publisher's own namespace. Thumbnails count against the same quota and
// move with their parent; never send a separate delete for them or a path from the link.
async function listPrefix(client: BackendClient, root: string): Promise<DriveFile[]> {
  const files: DriveFile[] = [];
  let after: string | undefined;
  for (;;) {
    const page: { files: DriveFile[]; more?: boolean } = await client.call("drive.list", { prefix: root, limit: 500, ...(after ? { after } : {}) });
    files.push(...page.files.filter((file) => file.path.startsWith(root)));
    if (!page.more) return files;
    const last = page.files.at(-1)?.path;
    if (!last || last === after || !last.startsWith(root)) throw new Error("Invalid Drive cursor");
    after = last;
  }
}

async function listCopies(client: BackendClient): Promise<DriveFile[]> {
  const files = await listPrefix(client, prefix);
  if (files.some((file) => evidenceThumbnailDrivePath(file.path))) {
    const thumbnails = await listPrefix(client, `${EVIDENCE_THUMBNAIL_DRIVE_ROOT}/${prefix}`);
    const sizes = new Map(thumbnails.map((file) => [file.path, file.sizeBytes]));
    for (const file of files) file.sizeBytes += sizes.get(evidenceThumbnailDrivePath(file.path) ?? "") ?? 0;
  }
  return files.sort((a, b) => b.sizeBytes - a.sizeBytes || b.updatedAt - a.updatedAt);
}

// Freeze the exact revisions shown before confirmation. A folder delete without expectedFiles
// would also take new copies from other devices and files replaced while the dialog was open.
async function removeCopies(client: BackendClient, files: DriveFile[]): Promise<void> {
  if (files.length === 1) {
    const file = files[0]!;
    await client.call("drive.moveToTrash", { paths: [file.path], exact: true, expectedUpdatedAt: file.updatedAt });
    return;
  }
  const encoder = new TextEncoder();
  let batch: DriveExpectedFile[] = [];
  let bytes = 2;
  const flush = async () => {
    await client.call("drive.moveToTrash", { paths: [prefix], expectedFiles: batch });
    batch = [];
    bytes = 2;
  };
  for (const { path, updatedAt } of files) {
    const entry = { path, updatedAt };
    const size = encoder.encode(JSON.stringify(entry)).length + 1;
    if (batch.length >= DRIVE_FOLDER_TRASH_MAX_FILES || bytes + size > DRIVE_FOLDER_TRASH_MAX_BYTES) await flush();
    batch.push(entry);
    bytes += size;
  }
  if (batch.length) await flush();
}

type Prompt = { title: string; body: string; confirmLabel: string };
type Props = { bottom?: number; confirmRemoval?: (prompt: Prompt) => Promise<boolean> };

export function AutomaticCopies(props: Props) {
  const epoch = useBackendAccountEpoch();
  return <CopyList key={epoch} {...props} />;
}

function CopyList({ bottom = 0, confirmRemoval }: Props) {
  const t = useT();
  const plural = useTPlural();
  const tk = useTokens();
  const owner = readBackendAccountOwner();
  const bound = useMemo(() => owner ? accountBoundClient(owner) : null, [owner]);
  const [revision, refresh] = useState(0);
  const [files, setFiles] = useState<DriveFile[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ files: DriveFile[]; prompt: Prompt } | null>(null);
  const phone = Boolean(confirmRemoval);
  useEffect(() => {
    if (!bound) return;
    let live = true;
    const client = bound.newClient();
    setFailed(false);
    void listCopies(client).then(
      (rows) => { if (live && bound.current()) setFiles(rows); },
      () => { if (live && bound.current()) setFailed(true); },
    );
    return () => {
      live = false;
      client.dispose();
    };
  }, [bound, revision]);

  const remove = async (snapshot: DriveFile[]) => {
    if (!bound?.current() || busy) return;
    setBusy(true);
    const client = bound.newClient();
    try {
      await removeCopies(client, snapshot);
    } catch {
      if (bound.current()) showToast({ title: t("cloudDrive.trash.deleteFailed"), description: t("cloudDrive.tryAgainSoon"), variant: "error" });
    } finally {
      client.dispose();
      setBusy(false);
      setFiles(null);
      refresh((n) => n + 1);
    }
  };
  const request = async (snapshot: DriveFile[], all: boolean) => {
    const confirmLabel = t(all ? "shell.files.copies.removeAll" : "shell.files.copies.remove");
    const size = formatByteSize(snapshot.reduce((sum, file) => sum + file.sizeBytes, 0));
    const title = `${all ? confirmLabel : snapshot[0]!.name} · ${size}`;
    const prompt = { title, body: t("shell.files.copies.impact"), confirmLabel };
    if (!confirmRemoval) setPending({ files: snapshot, prompt });
    else if (await confirmRemoval(prompt)) await remove(snapshot);
  };
  const meta = look(phone ? 14 : fontSize.sm, 400, { lh: 1.4 });
  const name = look(phone ? 16 : fontSize.base, 500);
  const total = files?.reduce((sum, file) => sum + file.sizeBytes, 0) ?? 0;
  return (
    <col id="automatic-copies" grow={1} minH={0} w="full" scrollY pt={10} pb={bottom + 24} px={16}>
      <text {...meta} color={tk.c.textMuted} pb={14}>{t("shell.files.copies.about")}</text>
      {failed || !bound ? (
        <col gap={10} align="start">
          <text {...meta} color={tk.c.textMuted}>{t("shell.files.copies.loadFailed")}</text>
          <Button onPress={() => refresh((n) => n + 1)}>{t("common.tryAgain")}</Button>
        </col>
      ) : !files || files.length === 0 ? (
        <text {...name} color={tk.c.textBase}>{t(files ? "shell.files.copies.empty" : "common.loading")}</text>
      ) : (
        <>
          <row align="center" gap={8} pb={8}>
            <col grow={1} minW={0}>
              <text {...look(fontSize.lg, 600)} color={tk.c.textStrong}>{formatByteSize(total)}</text>
              <text {...meta} color={tk.c.textMuted}>{plural("shell.display.driveTrash.folderFiles", files.length)}</text>
            </col>
            <Button id="copies-remove-all" size={phone ? "lg" : "sm"} disabled={busy} onPress={() => void request(files, true)}>{t("shell.files.copies.removeAll")}</Button>
          </row>
          <list w="full" estimate={phone ? 68 : 58} growth={false}>
            {files.map((file, index) => (
              <row key={file.path} role="listitem" w="full" gap={12} align="center" py={10}>
                <DisplayTabIcon kind={kindForPath(file.name) ?? "download"} size={18} color={tk.c.textMuted} />
                <col grow={1} minW={0} gap={2}>
                  <text {...name} color={tk.c.textStrong} nowrap truncate title={file.name}>{file.name}</text>
                  <text {...meta} color={tk.c.textMuted} nowrap truncate>{file.path.split("/")[1]}</text>
                </col>
                <text {...meta} color={tk.c.textBase} features="'tnum' 1" shrink={false}>{formatByteSize(file.sizeBytes)}</text>
                <IconButton id={`copies-remove-${index}`} size={phone ? "xl" : "md"} diameter={44} icon={Icons.stella.Trash2} label={`${t("shell.files.copies.remove")}: ${file.name}`} title={t("shell.files.copies.remove")} disabled={busy} onPress={() => void request([file], false)} />
              </row>
            ))}
          </list>
        </>
      )}
      {pending ? <ConfirmDialog id="copies-confirm" open {...pending.prompt} onOpenChange={(open) => { if (!open) setPending(null); }} onConfirm={() => remove(pending.files)} /> : null}
    </col>
  );
}