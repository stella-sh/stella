import { DurableObject } from "cloudflare:workers";
import { NEW_APPS_RETIRED, WorkspaceApps } from "./workspace-apps.js";
import { WorldSqlStore } from "./world/store.js";
import { dependencyBackupPrefix, type StoredDependencyBackup } from "./sandbox-dependencies.js";
import type { DiskClass } from "./instance-size.js";
import type { WorldListingEntry, WorldToolCall } from "./world/types.js";
import { saveExpiryMs, type WorldView } from "./world/view.js";

const SAVES_SWEEP_KEY = "savesSweptAt";
const SAVES_SWEEP_EVERY_MS = 6 * 3_600_000;

export type ContainerSnapshot = {
  id: string;
  size: number;
  image: string;
  takenAt: number;
  sandbox: string;
};

const CONTAINER_SNAPSHOT_KEY = "containerSnapshot";
const DEPENDENCY_BACKUP_KEY = "dependencyBackup";

const slotKey = (key: string, slot: DiskClass): string =>
  slot === "standard" ? key : `${key}:${slot}`;

const sandboxKey = (key: string, slot: DiskClass, sandbox: string): string => `${slotKey(key, slot)}@${sandbox}`;

export class WorldStore extends DurableObject<Env> {
  private readonly world: WorldSqlStore;
  private readonly apps: WorkspaceApps;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.world = new WorldSqlStore(
      ctx.storage.sql,
      env.WORLDS_BUCKET,
      Date.now,
      ctx.id.toString(),
    );
    this.apps = new WorkspaceApps(this.world, ctx, env);
    void ctx.blockConcurrencyWhile(() => {
      this.world.initialize();
      return Promise.resolve();
    });
  }

  #legacyMoved = false;

  /** Runs before anything reads or writes through a view, so a view never sees the workspace from before saves. */
  async #viewReady(view: WorldView | undefined): Promise<void> {
    if (!view || this.#legacyMoved) return;
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.world.moveLegacyWorkspaceToSave();
    });
    this.#legacyMoved = true;
    await this.scheduleGcAlarm(Date.now() + SAVES_SWEEP_EVERY_MS);
  }

  /** The tasks' saves, newest use first. */
  async saves() {
    await this.#viewReady({ key: "" });
    return this.world.saves().sort((left, right) => right.accessedAt - left.accessedAt);
  }

  touchSave(key: string): void {
    this.world.touchSave(key);
  }

  children(path: string, limit?: number, after?: string) {
    return this.world.children(path, limit, after);
  }

  private async scheduleGcAlarm(at: number | null): Promise<void> {
    if (at === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  stat(path: string) {
    return this.world.stat(path);
  }

  list(
    prefix: string,
    options: { cursor?: string; limit?: number } = {},
  ) {
    return this.world.list(prefix, options);
  }

  readFile(
    path: string,
    options: { offset?: number; length?: number; sha256?: string } = {},
  ) {
    return this.world.readFile(path, options);
  }

  async readFiles(paths: string[]): Promise<Array<Uint8Array | null>> {
    return await Promise.all(paths.map((path) => this.world.readFile(path)));
  }

  writeFile(
    path: string,
    bytes: Uint8Array,
    options: { mode?: number; mtime?: number; baseRevision?: number } = {},
  ) {
    return this.ctx.blockConcurrencyWhile(() =>
      this.world.writeFile(path, bytes, options),
    );
  }

  async putBlobs(stream: ReadableStream<Uint8Array>) {
    const outcomes = await this.world.putBlobs(stream);
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return outcomes;
  }

  async putBlob(
    stream: ReadableStream<Uint8Array>,
    input: { sha256: string; size: number },
  ) {
    const outcome = await this.world.putBlob(stream, input);
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return outcome;
  }

  async putBlobPart(
    stream: ReadableStream<Uint8Array>,
    input: { sha256: string; size: number; offset: number; length: number },
  ) {
    // Armed before any piece lands, so pieces of an upload that never finishes are swept.
    await this.scheduleGcAlarm(Date.now() + SAVES_SWEEP_EVERY_MS);
    const outcome = await this.world.putBlobPart(stream, input);
    if (outcome) await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return outcome;
  }

  async beginR2Upload(input: { sha256: string; size: number; partBytes: number }) {
    // Armed before any part lands, so an upload that never finishes is abandoned by the sweep.
    await this.scheduleGcAlarm(Date.now() + SAVES_SWEEP_EVERY_MS);
    const state = await this.world.beginR2Upload(input.sha256, input.size, input.partBytes);
    if (state.exists) await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return state;
  }

  r2UploadTarget(sha256: string) {
    return this.world.r2UploadTarget(sha256);
  }

  recordR2Part(input: { sha256: string; uploadId: string; partNumber: number; etag: string }) {
    return this.world.recordR2Part(input.sha256, input.uploadId, input.partNumber, input.etag);
  }

  async finishR2Upload(input: { sha256: string; uploadId: string }) {
    const stored = await this.world.finishR2Upload(input.sha256, input.uploadId);
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return stored;
  }

  discardR2Upload(input: { sha256: string; uploadId: string }) {
    return this.world.discardR2Upload(input.sha256, input.uploadId);
  }

  mkdir(path: string, options: { mode?: number } = {}) {
    return this.ctx.blockConcurrencyWhile(() =>
      this.world.mkdir(path, options),
    );
  }

  remove(path: string, options: { recursive?: boolean } = {}) {
    return this.ctx.blockConcurrencyWhile(() =>
      this.world.remove(path, options),
    );
  }

  rename(from: string, to: string) {
    return this.ctx.blockConcurrencyWhile(() => this.world.rename(from, to));
  }

  symlink(path: string, target: string) {
    return this.ctx.blockConcurrencyWhile(() =>
      this.world.symlink(path, target),
    );
  }

  async tool(call: WorldToolCall) {
    const result = await (call.name === "Read" ||
    call.name === "Grep" ||
    call.name === "glob"
      ? this.world.tool(call)
      : this.ctx.blockConcurrencyWhile(() => this.world.tool(call)));
    if (
      result.ok &&
      call.name !== "Read" &&
      call.name !== "Grep" &&
      call.name !== "glob" &&
      JSON.stringify(call.arguments).includes("stella.app.json")
    ) {
      const apps = await this.apps.reconcile();
      return {
        ...result,
        output:
          result.output +
          "\nApp build status: " +
          JSON.stringify(apps) +
          (this.apps.refused.length > 0
            ? `\nNot built (${this.apps.refused.join(", ")}): ${NEW_APPS_RETIRED}`
            : ""),
      };
    }
    return result;
  }

  listWorkspaceApps() {
    return this.apps.reconcile();
  }
  workspaceAppPreview(slug: string, revision: string) {
    return this.apps.preview(slug, revision);
  }
  putWorkspaceAppPreview(slug: string, revision: string, bytes: Uint8Array) {
    return this.apps.putPreview(slug, revision, bytes);
  }
  fetchWorkspaceApp(slug: string, request: Request) {
    return this.apps.fetch(slug, request);
  }

  async checkpoint(options: { historyCursor: string }) {
    const result = await this.ctx.blockConcurrencyWhile(() =>
      this.world.checkpoint(options),
    );
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return result;
  }

  async erasePaths(paths: readonly string[]) {
    const removed = await this.ctx.blockConcurrencyWhile(() =>
      this.world.erasePaths(paths),
    );
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt() ?? Date.now() + 1_000);
    return removed;
  }

  async purgeHistory(paths: readonly string[]) {
    const dropped = await this.ctx.blockConcurrencyWhile(() =>
      Promise.resolve(this.world.purgeHistory(paths)),
    );
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt() ?? Date.now() + 1_000);
    return dropped;
  }

  manifest(
    manifestId: string,
    options: { cursor?: string; limit?: number } = {},
  ) {
    return this.world.manifest(manifestId, options);
  }

  head() {
    return this.world.head();
  }

  /**
   * Container snapshots and installed-dependency backups belong to the sandbox that took them, which is one task's
   * (an agent thread keeps its sandbox) or the orchestrator's own: a new task boots clean from the image instead of
   * from another task's disk. Keys from before this (no sandbox) are never restored and expire with the rest.
   */
  containerSnapshot(slot: DiskClass, sandbox: string): ContainerSnapshot | null {
    return this.ctx.storage.kv.get<ContainerSnapshot>(sandboxKey(CONTAINER_SNAPSHOT_KEY, slot, sandbox)) ?? null;
  }

  recordContainerSnapshot(snapshot: ContainerSnapshot, slot: DiskClass): void {
    this.ctx.storage.kv.put(sandboxKey(CONTAINER_SNAPSHOT_KEY, slot, snapshot.sandbox), snapshot);
  }

  forgetContainerSnapshot(match: { id?: string; sandbox?: string }): void {
    for (const key of this.#containerStateKeys()) {
      if (!key.startsWith(CONTAINER_SNAPSHOT_KEY)) continue;
      const current = this.ctx.storage.kv.get<ContainerSnapshot>(key);
      if (
        current &&
        ((match.id !== undefined && current.id === match.id) ||
          (match.sandbox !== undefined && current.sandbox === match.sandbox))
      ) {
        this.ctx.storage.kv.delete(key);
      }
    }
  }

  // A 20 GB container restores the 12 GB one's backup (it fits) until it has saved one of its own.
  dependencyBackup(slot: DiskClass, sandbox: string): StoredDependencyBackup | null {
    return (
      this.#dependencyBackupIn(slot, sandbox) ??
      (slot === "large" ? this.#dependencyBackupIn("standard", sandbox) : null)
    );
  }

  #dependencyBackupIn(slot: DiskClass, sandbox: string): StoredDependencyBackup | null {
    return this.ctx.storage.kv.get<StoredDependencyBackup>(sandboxKey(DEPENDENCY_BACKUP_KEY, slot, sandbox)) ?? null;
  }

  replaceDependencyBackup(
    next: StoredDependencyBackup,
    slot: DiskClass,
    sandbox: string,
  ): StoredDependencyBackup | null {
    const previous = this.#dependencyBackupIn(slot, sandbox);
    this.ctx.storage.kv.put(sandboxKey(DEPENDENCY_BACKUP_KEY, slot, sandbox), next);
    return previous;
  }

  forgetDependencyBackup(recordId: string): void {
    for (const key of this.#containerStateKeys()) {
      if (!key.startsWith(DEPENDENCY_BACKUP_KEY)) continue;
      if (this.ctx.storage.kv.get<StoredDependencyBackup>(key)?.record.id === recordId) {
        this.ctx.storage.kv.delete(key);
      }
    }
  }

  forgetContainerState(): void {
    for (const key of this.#containerStateKeys()) this.ctx.storage.kv.delete(key);
  }

  async #deleteDependencyBackup(backup: StoredDependencyBackup): Promise<void> {
    const name = this.ctx.id.name;
    if (!name) return;
    await this.env.BACKUP_BUCKET.delete(`${dependencyBackupPrefix(name)}${backup.record.id}.tar.zst`);
  }

  pushReceiptLookup(pushId: string) {
    return this.world.pushReceiptLookup(pushId);
  }

  async pushChanges(
    input: {
      entries: WorldListingEntry[];
      deleted: string[];
      baseRevision?: number;
      pushId?: string;
    },
    view?: WorldView,
  ) {
    await this.#viewReady(view);
    const result = await this.ctx.blockConcurrencyWhile(() =>
      this.world.pushChanges(input, view),
    );
    if (
      result.revision !== result.previousRevision &&
      [...input.entries.map((entry) => entry.path), ...input.deleted].some(
        (path) =>
          path === "stella.app.json" || path.endsWith("/stella.app.json"),
      )
    )
      await this.apps.reconcile();
    return result;
  }

  async pushDiff(input: {
    entries: WorldListingEntry[];
    deleted: string[];
    baseRevision?: number;
  }) {
    const result = await this.ctx.blockConcurrencyWhile(() =>
      this.world.pushDiff(input),
    );
    if (input.entries.some((e) => e.path.endsWith("/stella.app.json")))
      await this.apps.reconcile();
    return result;
  }

  usage() {
    return this.world.usage();
  }

  async commitShell(input: Parameters<WorldSqlStore["commitShell"]>[0]) {
    const result = await this.ctx.blockConcurrencyWhile(() =>
      this.world.commitShell(input),
    );
    if (
      result.status === "committed" &&
      input.entries.some(
        (entry) =>
          entry.path === "stella.app.json" ||
          entry.path.endsWith("/stella.app.json"),
      )
    )
      await this.apps.reconcile();
    return result;
  }

  async changesSince(revision: number, view?: WorldView) {
    await this.#viewReady(view);
    return await this.world.changesSince(revision, view);
  }

  exportBlob(sha256: string) {
    return this.world.exportBlob(sha256);
  }

  blobLocation(sha256: string) {
    return this.world.blobLocation(sha256);
  }

  async exportTar(manifestId?: string, view?: WorldView, options: { deferR2?: boolean } = {}) {
    await this.#viewReady(view);
    return this.world.exportTar(manifestId, view, options);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const swept = this.ctx.storage.kv.get<number>(SAVES_SWEEP_KEY) ?? 0;
    if (now - swept >= SAVES_SWEEP_EVERY_MS) {
      this.ctx.storage.kv.put(SAVES_SWEEP_KEY, now);
      await this.#sweepSaves(now);
    }
    await this.world.collectGarbage(100);
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    if (this.world.saves().length > 0 || this.world.hasBlobParts() || this.world.hasR2Uploads() || this.world.hasR2Garbage() || this.#containerStateKeys().length > 0) {
      await this.scheduleGcAlarm(now + SAVES_SWEEP_EVERY_MS);
    }
  }

  /** Expired saves go, and with them the container snapshots and installed-dependency backups no task used since. */
  async #sweepSaves(now: number): Promise<void> {
    const maxAgeMs = saveExpiryMs(this.env.WORKSPACE_SAVE_EXPIRY_DAYS);
    const expired = await this.ctx.blockConcurrencyWhile(() => this.world.expireSaves(maxAgeMs));
    this.world.dropStaleBlobParts();
    await this.world.dropStaleR2Uploads();
    this.world.dropOldPushReceipts();
    const stale: StoredDependencyBackup[] = [];
    for (const key of this.#containerStateKeys()) {
      const value = this.ctx.storage.kv.get<ContainerSnapshot | StoredDependencyBackup>(key);
      if (!value || now - value.takenAt < maxAgeMs) continue;
      if ("record" in value) stale.push(value);
      this.ctx.storage.kv.delete(key);
    }
    for (const backup of stale) {
      await this.#deleteDependencyBackup(backup).catch(() => undefined);
    }
    if (expired.length > 0 || stale.length > 0) {
      console.log(
        JSON.stringify({
          level: "info",
          event: "world_saves_expired",
          saves: expired.length,
          dependencyBackups: stale.length,
        }),
      );
    }
  }

  #containerStateKeys(): string[] {
    return [CONTAINER_SNAPSHOT_KEY, DEPENDENCY_BACKUP_KEY].flatMap((prefix) =>
      [...this.ctx.storage.kv.list({ prefix })].map(([key]) => key),
    );
  }
}
