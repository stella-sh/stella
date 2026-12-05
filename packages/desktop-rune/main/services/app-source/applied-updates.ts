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

export const noteRunningHead = (dataDir: string, head: string, wentBackFrom: string | null): Promise<void> =>
  change(dataDir, (file) => {
    if (file.running === head) return null;
    if (!file.running) return { ...file, running: head };
    const moved: AppliedStellaUpdate = {
      id: randomUUID(),
      at: Date.now(),
      from: file.running,
      to: head,
      kind: "moved",
      ...(wentBackFrom && wentBackFrom === file.running ? { wentBackFrom } : {}),
    };
    return { running: head, updates: [...file.updates, moved] };
  });
export const markStellaUpdateRuntime = (dataDir: string, to: string, runtime: StellaUpdateRuntime): Promise<void> =>
  change(dataDir, (file) => {
    const update = file.updates.findLast((entry) => entry.to === to && entry.took === "runtime");
    if (!update || update.runtime === runtime) return null;
    return { ...file, updates: file.updates.map((entry) => (entry === update ? { ...entry, runtime } : entry)) };
  });
