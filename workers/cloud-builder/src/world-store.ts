import { DurableObject } from "cloudflare:workers";
import { log } from "./build-session/shared/keys.js";
import { sweepOpenUploads } from "./world/abort-uploads.js";
import { UploadChecks } from "./world/upload-checks.js";
import { WorldSqlStore } from "./world/store.js";
import { dependencyBackupPrefix, type StoredDependencyBackup } from "./sandbox-dependencies.js";
import type { DiskClass } from "./instance-size.js";
import type { WorldListingEntry, WorldToolCall } from "./world/types.js";
import { saveExpiryMs, type WorldView } from "./world/view.js";

const WORLD_CLOSED = "workspaceClosed";
const WORLD_FINAL_SWEEP = "workspaceFinalSweep";
const WORLD_READ_LANES = 16;
const DOWNLOAD_IDLE_MS = 60_000;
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

const dropRetiredAppReleases = (storage: DurableObjectStorage): void => {
  let dropped = 0;
  for (;;) {
    const keys = [...storage.kv.list({ prefix: "workspace-app", limit: 32 })].map(([key]) => key);
    if (keys.length === 0) break;
    for (const key of keys) storage.kv.delete(key);
    dropped += keys.length;
  }
  if (dropped > 0) log("info", "world_retired_app_releases_dropped", { keys: dropped });
};

export class WorldStore extends DurableObject<Env> {
  private readonly store: WorldSqlStore;
  private closing = false;
  private writers = 0;

  private get world(): WorldSqlStore {
    if (this.closing) throw new Error("Workspace deleted.");
    return this.store;
  }

  // Streaming uploads and the alarm can yield to another RPC. All other file mutations
  // already run under blockConcurrencyWhile. Never sweep out from under an R2 put.
  private async writing<T>(run: (store: WorldSqlStore) => Promise<T>): Promise<T> {
    const store = this.world;
    this.writers++;
    try {
      return await run(store);
    } finally {
      this.writers--;
    }
  }

  /** Only called after the account is permanently fenced. A returned false keeps the
   * account purge job pending. Preserve the original (possibly random) scope and the
   * multipart IDs until after R2 is empty, including across retries or object resets. */
  async deleteWorkspace(): Promise<boolean> {
    const storage = this.ctx.storage;
    if (storage.kv.get(WORLD_CLOSED) === "done") return true;
    this.closing = true;
    storage.kv.put(WORLD_CLOSED, "closing");
    if (this.writers || this.store.exportsStreaming()) return false;
    if (!await this.store.abortWorkspaceUploads()) return false;
    // Delete by prefix, not by reference, to include interrupted uploads, obsolete
    // generations and garbage. Global legacy blobs/<sha> are not owner-exclusive.
    const prefix = this.store.scopedR2Prefix();
    if (!await this.sweepWorkspaceFiles(prefix)) return false;
    await this.ctx.blockConcurrencyWhile(async () => {
      const erased = storage.deleteAll();
      // An R2 PUT already sent before a DO crash may outlive its writer
      // count. Persist only the opaque prefix alongside the tombstone until
      // a second sweep, including for worlds with a legacy random scope.
      storage.kv.put(WORLD_CLOSED, "done");
      storage.kv.put(WORLD_FINAL_SWEEP, prefix);
      await Promise.all([erased, storage.setAlarm(Date.now() + 15 * 60_000)]);
    });
    return true;
  }

  private async sweepWorkspaceFiles(prefix: string): Promise<boolean> {
    if (!await sweepOpenUploads(this.env, prefix, this.ctx.storage)) return false;
    const bucket = this.env.WORLDS_BUCKET;
    for (let page = 0; page < 16; page++) {
      const listing = await bucket.list({ prefix, limit: 1000 });
      if (listing.objects.length) await bucket.delete(listing.objects.map(({ key }) => key));
      if (!listing.truncated) return true;
    }
    return false;
  }

  private async finishWorkspaceDeletion(): Promise<void> {
    const storage = this.ctx.storage;
    const prefix = storage.kv.get<string>(WORLD_FINAL_SWEEP);
    if (!prefix) return;
    // Re-arm before I/O: failures must survive even the last platform retry.
    await storage.setAlarm(Date.now() + 60_000);
    if (await this.sweepWorkspaceFiles(prefix)) {
      storage.kv.delete(WORLD_FINAL_SWEEP);
      await storage.deleteAlarm();
    }
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new WorldSqlStore(
      ctx.storage.sql,
      env.WORLDS_BUCKET,
      Date.now,
      ctx.id.toString(),
      (run) => ctx.storage.transactionSync(run),
    );
    void ctx.blockConcurrencyWhile(async () => {
      const closed = ctx.storage.kv.get<string>(WORLD_CLOSED);
      this.closing = !!closed;
      if (closed === "done") return Promise.resolve();
      this.store.initialize();
      dropRetiredAppReleases(ctx.storage);
      await this.scheduleGcAlarm(this.store.nextGcAlarmAt());
    });
  }

  // Reject stale callers *outside* the input gate. Throwing inside would reset the
  // object, so a sandbox retrying saves could repeatedly interrupt the deletion.
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("Workspace deleted.");
    return this.ctx.blockConcurrencyWhile<{ value: T } | { error: Error }>(async () => {
      // A capacity refusal is a preflight outcome, not a failed transaction.
      // Propagate it outside the gate without restarting other active streams.
      try {
        const value = await operation();
        await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
        return { value };
      } catch (error) {
        if (error instanceof Error && error.message === "world_index_capacity") return { error };
        throw error;
      }
    }).then((result) => {
      if ("error" in result) throw result.error;
      return result.value;
    });
  }

  #legacyMoved = false;

  async #viewReady(view: WorldView | undefined): Promise<void> {
    if (!view || this.#legacyMoved) return;
    await this.exclusive(async () => {
      await this.world.moveLegacyWorkspaceToSave();
    });
    this.#legacyMoved = true;
    await this.scheduleGcAlarm(Date.now() + SAVES_SWEEP_EVERY_MS);
  }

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
    if (at === null || this.closing) return;
    const current = await this.ctx.storage.getAlarm();
    if (!this.closing && (current === null || at < current)) {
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
    return this.reading(() => this.world.readFile(path, options));
  }

  async readFiles(paths: string[]): Promise<Array<Uint8Array | null>> {
    return await this.reading(() => Promise.all(paths.map((path) => this.world.readFile(path))));
  }

  writeFile(
    path: string,
    bytes: Uint8Array,
    options: { mode?: number; mtime?: number; baseRevision?: number } = {},
  ) {
    return this.exclusive(() =>
      this.world.writeFile(path, bytes, options),
    );
  }

  async putBlobs(stream: ReadableStream<Uint8Array>) {
    await this.scheduleGcAlarm(Date.now() + 60_000);
    const outcomes = await this.writing((world) => world.putBlobs(stream));
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return outcomes;
  }

  async putBlob(
    stream: ReadableStream<Uint8Array>,
    input: { sha256: string; size: number },
  ) {
    await this.scheduleGcAlarm(Date.now() + 60_000);
    const outcome = await this.writing((world) => world.putBlob(stream, input));
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return outcome;
  }

  async putBlobPart(
    stream: ReadableStream<Uint8Array>,
    input: { sha256: string; size: number; offset: number; length: number },
  ) {
    await this.scheduleGcAlarm(Date.now() + SAVES_SWEEP_EVERY_MS);
    const outcome = await this.writing((world) => world.putBlobPart(stream, input));
    if (outcome) await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return outcome;
  }

  async beginR2Upload(input: { sha256: string; size: number; partBytes: number }) {
    await this.scheduleGcAlarm(Date.now() + SAVES_SWEEP_EVERY_MS);
    const state = await this.writing((world) => world.beginR2Upload(input.sha256, input.size, input.partBytes));
    if (state.exists) await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    else {
      // A retry after an interrupted save may find an assembled, unpublished
      // object. Resume checking it before asking for any more file bytes.
      const target = this.world.r2UploadTarget(input.sha256);
      if (target && Object.keys(target.parts).length === Math.ceil(target.size / target.partBytes) &&
          await this.env.WORLDS_BUCKET.head(target.r2Key)) return { checking: target.uploadId };
    }
    return state;
  }

  r2UploadTarget(sha256: string) {
    return this.world.r2UploadTarget(sha256);
  }

  recordR2Part(input: { sha256: string; uploadId: string; partNumber: number; etag: string }) {
    return this.world.recordR2Part(input.sha256, input.uploadId, input.partNumber, input.etag);
  }

  private readonly uploadChecks = new UploadChecks(this.ctx);

  async verifyR2Upload(input: { sha256: string; uploadId: string; until: number }) {
    const status = await this.writing((world) =>
      this.uploadChecks.step(world, this.env.WORLDS_BUCKET, input.sha256, input.uploadId, input.until),
    );
    if (status === "stored") await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return status;
  }

  async finishR2Upload(input: { sha256: string; uploadId: string; verifiedSha256: string }) {
    // Refuse a completion from a pre-verification Worker still draining.
    if (input.verifiedSha256 !== input.sha256) return false;
    const stored = await this.writing((world) => world.finishR2Upload(input.sha256, input.uploadId));
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return stored;
  }

  discardR2Upload(input: { sha256: string; uploadId: string }) {
    return this.writing((world) => world.discardR2Upload(input.sha256, input.uploadId));
  }

  mkdir(path: string, options: { mode?: number } = {}) {
    return this.exclusive(() =>
      this.world.mkdir(path, options),
    );
  }

  remove(path: string, options: { recursive?: boolean } = {}) {
    return this.exclusive(() =>
      this.world.remove(path, options),
    );
  }

  rename(from: string, to: string) {
    return this.exclusive(() => this.world.rename(from, to));
  }

  symlink(path: string, target: string) {
    return this.exclusive(() =>
      this.world.symlink(path, target),
    );
  }

  tool(call: WorldToolCall) {
    return call.name === "Read" || call.name === "Grep" || call.name === "glob"
      ? this.reading(() => this.world.tool(call))
      : this.exclusive(() => this.world.tool(call));
  }

  async checkpoint(options: { historyCursor: string }) {
    const result = await this.exclusive(() =>
      this.world.checkpoint(options),
    );
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    return result;
  }

  async erasePaths(paths: readonly string[]) {
    const removed = await this.exclusive(() =>
      this.world.erasePaths(paths),
    );
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt() ?? Date.now() + 1_000);
    return removed;
  }

  async purgeHistory(paths: readonly string[]) {
    const dropped = await this.exclusive(() =>
      Promise.resolve(this.world.purgeHistory(paths)),
    );
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt() ?? Date.now() + 1_000);
    return dropped;
  }

  manifest(
    manifestId: string,
    options: { cursor?: string; limit?: number } = {},
  ) {
    return this.reading(() => this.world.manifest(manifestId, options));
  }

  head() {
    return this.world.head();
  }

  containerSnapshot(slot: DiskClass, sandbox: string): ContainerSnapshot | null {
    return this.ctx.storage.kv.get<ContainerSnapshot>(sandboxKey(CONTAINER_SNAPSHOT_KEY, slot, sandbox)) ?? null;
  }

  recordContainerSnapshot(snapshot: ContainerSnapshot, slot: DiskClass): void {
    if (this.closing) return;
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

  dependencyBackup(slot: DiskClass, sandbox: string): StoredDependencyBackup | null {
    return (
      this.#dependencyBackupIn(slot, sandbox) ??
      (slot === "large" ? this.#dependencyBackupIn("standard", sandbox) : null)
    );
  }

  #dependencyBackupIn(slot: DiskClass, sandbox: string): StoredDependencyBackup | null {
    return this.ctx.storage.kv.get<StoredDependencyBackup>(sandboxKey(DEPENDENCY_BACKUP_KEY, slot, sandbox)) ?? null;
  }

  async replaceDependencyBackup(
    next: StoredDependencyBackup,
    slot: DiskClass,
    sandbox: string,
  ): Promise<StoredDependencyBackup | null> {
    if (this.closing) throw new Error("Workspace deleted.");
    const key = sandboxKey(DEPENDENCY_BACKUP_KEY, slot, sandbox);
    const previous = this.#dependencyBackupIn(slot, sandbox);
    if (next.bytes <= 0 || next.record.size <= 0) {
      this.ctx.storage.kv.delete(key);
      await this.#deleteDependencyBackup(next).catch(() => undefined);
      return previous;
    }
    this.ctx.storage.kv.put(key, next);
    await this.scheduleGcAlarm(Date.now() + SAVES_SWEEP_EVERY_MS);
    return previous;
  }

  async forgetDependencyBackup(recordId: string): Promise<void> {
    const backups: StoredDependencyBackup[] = [];
    for (const key of this.#containerStateKeys()) {
      if (!key.startsWith(DEPENDENCY_BACKUP_KEY)) continue;
      const value = this.ctx.storage.kv.get<StoredDependencyBackup>(key);
      if (value?.record.id === recordId) {
        backups.push(value);
        this.ctx.storage.kv.delete(key);
      }
    }
    for (const backup of backups) {
      await this.#deleteDependencyBackup(backup).catch(() => undefined);
    }
  }

  async forgetContainerState(): Promise<void> {
    const backups: StoredDependencyBackup[] = [];
    for (const key of this.#containerStateKeys()) {
      if (key.startsWith(DEPENDENCY_BACKUP_KEY)) {
        const value = this.ctx.storage.kv.get<StoredDependencyBackup>(key);
        if (value) backups.push(value);
      }
      this.ctx.storage.kv.delete(key);
    }
    for (const backup of backups) {
      await this.#deleteDependencyBackup(backup).catch(() => undefined);
    }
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
    return await this.exclusive(() =>
      this.world.pushChanges(input, view),
    );
  }

  async pushDiff(input: {
    entries: WorldListingEntry[];
    deleted: string[];
    baseRevision?: number;
  }) {
    return await this.exclusive(() =>
      this.world.pushDiff(input),
    );
  }

  usage() {
    return this.world.usage();
  }

  async commitShell(input: Parameters<WorldSqlStore["commitShell"]>[0]) {
    return await this.exclusive(() =>
      this.world.commitShell(input),
    );
  }

  async changesSince(revision: number, view?: WorldView) {
    await this.#viewReady(view);
    return await this.world.changesSince(revision, view);
  }

  // A lane stays occupied until the response body has drained, not just until
  // its headers are sent. The alarm takes all lanes in turn, so a continuous
  // stream of new reads cannot keep postponing collection. No DO input gate:
  // the admitted calls must be able to wake up and finish their R2 I/O.
  private readLanes = WORLD_READ_LANES;
  private readonly readQueue: { lanes: number; start(): void }[] = [];

  private admitReads(): void {
    while (this.readQueue.length && this.readQueue[0]!.lanes <= this.readLanes) {
      const next = this.readQueue.shift()!;
      this.readLanes -= next.lanes;
      next.start();
    }
  }

  private async reading<T>(run: () => Promise<T>, lanes = 4, continuingTar = false): Promise<T> {
    await new Promise<void>((start) => {
      this.readQueue.push({ lanes, start });
      this.admitReads();
    });
    try {
      // Recheck deletion on admission. Already-open tars hold a deletion
      // lease across all pages; they may finish even after closing starts.
      if (lanes === WORLD_READ_LANES) return await this.writing(run);
      return await (continuingTar ? this.store : this.world).reading(run);
    } finally {
      this.readLanes += lanes;
      this.admitReads();
    }
  }

  // One shared wake-up per workspace, not a retained timer per GET or chunk.
  // Reject the pump's wait as well as aborting the transport: a write whose
  // peer never reads must not hold collection hostage while abort drains.
  private readonly downloads = new Map<(error: Error) => void, number>();
  private watchingDownloads = false;

  private async watchDownloads(): Promise<void> {
    if (this.watchingDownloads) return;
    this.watchingDownloads = true;
    try {
      while (this.downloads.size) {
        const next = Math.min(...this.downloads.values());
        await scheduler.wait(Math.max(0, next - Date.now()));
        for (const [expire, deadline] of this.downloads) {
          if (deadline > Date.now()) continue;
          this.downloads.delete(expire);
          expire(new Error("Workspace download idle for 60 seconds. Retry the download."));
        }
      }
    } finally {
      this.watchingDownloads = false;
    }
  }

  private sendDownload(plan: () => ReturnType<WorldSqlStore["download"]>, slots: number) {
    return new Promise<{ size: number; body: ReadableStream<Uint8Array> } | null>((resolve, reject) => {
      this.ctx.waitUntil(this.reading(async () => {
        const download = await plan();
        if (!download) return resolve(null);
        const { readable, writable } = new FixedLengthStream(download.size);
        const writer = writable.getWriter();
        let expire!: (error: Error) => void;
        const idle = new Promise<never>((_, reject) => { expire = reject; });
        this.downloads.set(expire, Date.now() + DOWNLOAD_IDLE_MS);
        this.ctx.waitUntil(this.watchDownloads());
        resolve({ size: download.size, body: readable });
        try {
          await Promise.race([idle, download.send(async (chunk) => {
            if (!this.downloads.has(expire)) throw new Error("Workspace download cancelled.");
            await writer.write(chunk);
            if (!this.downloads.has(expire)) throw new Error("Workspace download cancelled.");
            this.downloads.set(expire, Date.now() + DOWNLOAD_IDLE_MS);
          }).then(() => writer.close())]);
        } catch (error) {
          void writer.abort(error).catch(() => undefined);
        } finally {
          this.downloads.delete(expire);
        }
      }, slots).catch(reject));
    });
  }

  download(sha256s: string[]) {
    // A fan-out batch uses at most 512 KiB (one slot) and benefits from
    // overlapping R2 latency. Keep four wider lanes for single/large files.
    return this.sendDownload(() => this.world.download(sha256s), this.world.smallStandaloneBatch(sha256s) ? 1 : 4);
  }

  exportBlob(sha256: string, range?: { offset: number; length: number }) {
    return this.sendDownload(() => this.world.exportBlob(sha256, range), 4);
  }

  blobLocation(sha256: string) {
    return this.world.blobLocation(sha256, (run) => this.reading(run));
  }

  async exportTar(manifestId?: string, view?: WorldView, options: { deferR2?: boolean } = {}) {
    await this.#viewReady(view);
    return this.reading(() => this.world.exportTar(manifestId, view, options, (run) => this.reading(run, 4, true)));
  }

  async alarm(): Promise<void> {
    if (this.closing) return this.finishWorkspaceDeletion();
    await this.reading(() => this.maintain(), WORLD_READ_LANES);
  }

  private async maintain(): Promise<void> {
    const now = Date.now();
    const swept = this.ctx.storage.kv.get<number>(SAVES_SWEEP_KEY) ?? 0;
    if (now - swept >= SAVES_SWEEP_EVERY_MS) {
      this.ctx.storage.kv.put(SAVES_SWEEP_KEY, now);
      await this.#sweepSaves(now);
    }
    let retry = false;
    for (const run of [() => this.world.collectGarbage(256), () => this.world.maintainPacks(), () => this.world.maintainHistory()]) {
      try {
        await run();
      } catch (error) {
        // A bad object in one lane must not stop the other two from running.
        log("error", "world_storage_retry", { reason: String(error).slice(0, 200) });
        retry = true;
      }
    }
    if (retry) return await this.scheduleGcAlarm(Date.now() + 30_000);
    await this.scheduleGcAlarm(this.world.nextGcAlarmAt());
    if (this.world.hasSaves() || this.world.hasBlobParts() || this.world.hasR2Uploads() || this.world.hasR2Garbage() || this.#containerStateKeys().length > 0) {
      await this.scheduleGcAlarm(now + SAVES_SWEEP_EVERY_MS);
    }
  }

  async #sweepSaves(now: number): Promise<void> {
    const maxAgeMs = saveExpiryMs(this.env.WORKSPACE_SAVE_EXPIRY_DAYS);
    const expired = await this.exclusive(() => this.world.expireSaves(maxAgeMs));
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
