import { randomUUID } from "node:crypto";
import path from "node:path";
import { readPrivateJsonValueSync, writePrivateFile } from "@stella/node-shared/shared/private-fs";
import {
  newsStellaUpdates,
  readStellaUpdatesFile,
  STELLA_UPDATES_FILE,
  STELLA_UPDATES_KEPT,
  type AppliedStellaUpdate,
  type StellaUpdateRuntime,
  type StellaUpdatesFile,
} from "@stella/contracts/stella-updates";

export type StellaUpdateRecord = Omit<AppliedStellaUpdate, "id" | "at"> & { at?: number };

let writing: Promise<unknown> = Promise.resolve();

const fileOf = (dataDir: string) => path.join(dataDir, "state", STELLA_UPDATES_FILE);

const readFile = (dataDir: string): StellaUpdatesFile => readStellaUpdatesFile(readPrivateJsonValueSync(fileOf(dataDir)));

const change = (dataDir: string, edit: (file: StellaUpdatesFile) => StellaUpdatesFile | null): Promise<void> => {
  const next = writing.then(async () => {
    const edited = edit(readFile(dataDir));
    if (!edited) return;
    const kept = { ...edited, updates: newsStellaUpdates(edited, Date.now()).slice(-STELLA_UPDATES_KEPT) };
    await writePrivateFile(fileOf(dataDir), `${JSON.stringify(kept, null, 2)}\n`);
  });
  writing = next.catch(() => undefined);
  return next;
};

export const recordStellaUpdate = (dataDir: string, record: StellaUpdateRecord): Promise<void> =>
  change(dataDir, (file) => ({
    running: record.to,
    updates: [...file.updates, { ...record, id: randomUUID(), at: record.at ?? Date.now() }],
  }));

export const noteRunningHead = (dataDir: string, head: string, wentBackFrom: string | null, ownChanges?: "with" | "without", release?: number): Promise<void> =>
  change(dataDir, (file) => {
    const withoutOwnChanges = ownChanges === "without";
    if (file.running === head) return null;
    if (!file.running && !withoutOwnChanges) return { ...file, running: head };
    // Also from a clean release that stood in for a while to the person's own version again.
    const stoodIn = ownChanges === "with" && file.updates.at(-1)?.withoutOwnChanges === true && file.updates.at(-1)?.wentBackFrom === wentBackFrom;
    const wentBack = Boolean(wentBackFrom && (withoutOwnChanges || stoodIn || wentBackFrom === file.running));
    const moved: AppliedStellaUpdate = {
      id: randomUUID(),
      at: Date.now(),
      from: file.running ?? wentBackFrom ?? head,
      to: head,
      kind: "moved",
      ...(wentBackFrom && wentBack ? { wentBackFrom, ...(release ? { release } : {}) } : {}),
      ...(wentBack && ownChanges === "with" ? { withOwnChanges: true as const } : {}),
      ...(withoutOwnChanges ? { withoutOwnChanges: true as const } : {}),
    };
    return { running: head, updates: [...file.updates, moved] };
  });

/** What the person has to hear when the version that runs isn't the one their last update made, or null. */
export const lastWentBack = (dataDir: string): AppliedStellaUpdate | null => {
  const file = readFile(dataDir);
  const last = file.updates.at(-1);
  return last?.wentBackFrom && last.to === file.running && (last.withOwnChanges || last.withoutOwnChanges) ? last : null;
};

export const markStellaUpdateRuntime = (dataDir: string, to: string, runtime: StellaUpdateRuntime): Promise<void> =>
  change(dataDir, (file) => {
    const update = file.updates.findLast((entry) => entry.to === to && entry.took === "runtime");
    if (!update || update.runtime === runtime) return null;
    return { ...file, updates: file.updates.map((entry) => (entry === update ? { ...entry, runtime } : entry)) };
  });
