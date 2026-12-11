import { randomUUID } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "node:child_process";
import {
  USER_ASK_SECRET_HANDLE_PREFIX,
  normalizeSavedValuePart,
  savedServiceMatch,
  savedValueKey,
  savedValueLabel,
  type SecureValueStoreKind,
  type UserAskField,
  type UserAskFieldType,
  type UserAskStoredSecureValue,
} from "@stella/contracts/user-ask";
import {
  protectValue,
  readProtectedValue,
} from "@stella/node-shared/shared/protected-storage";
import { serverNow, steadyNow } from "@stella/contracts/server-clock";
import { readPrivateJsonFileSync, writePrivateFileSync } from "@stella/node-shared/shared/private-fs";
import {
  SAVED_VALUES_FORMAT_VERSION,
  matchSavedFields,
  type SavedValuePayload,
} from "@stella/contracts/saved-values";

export { matchSavedFields };

const INDEX_FILE = "user-ask-saved-values.json";
const LEGACY_FILE = "user-ask-secrets.json";
const LEGACY_SCOPE_PREFIX = "user-ask-secret";
const FILE_SCOPE_PREFIX = "user-ask-saved";
const KEYCHAIN_SERVICE = "Stella saved value";
const SECRET_SERVICE_ATTRIBUTE = "stella-saved-value";
const KEYCHAIN_CHUNK_BYTES = 1800;
const COMMAND_TIMEOUT_MS = 15_000;
export const FRESH_VALUE_TTL_MS = 30 * 60_000;

export type SavedField = {
  id: string;
  label: string;
  type: UserAskFieldType;
  sensitive: boolean;
  handle?: string;
};

export type SavedEntry = {
  id: string;
  service: string;
  account: string;
  label: string;
  fields: SavedField[];
  store: SecureValueStoreKind;
  chunks?: number;
  valueProtected?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
};

type IndexFile = { version: 1; entries: Record<string, SavedEntry> };

export type SecureValueOwner = { threadId?: string; conversationId?: string };

type FreshValue = {
  value: string;
  label: string;
  createdAt: number;
  expiresAt: number;
  owner: SecureValueOwner;
};

const freshUntil = (entry: FreshValue): number => Date.now() + entry.expiresAt - steadyNow();

export type SecureValueResolution =
  | { ok: true; value: string; label: string; fresh: boolean; expiresAt?: number }
  | { ok: false; reason: "expired" | "other_task" | "missing" };

const ownedBy = (owner: SecureValueOwner, requester: SecureValueOwner): boolean => {
  if (owner.threadId) return owner.threadId === requester.threadId;
  if (owner.conversationId) return owner.conversationId === requester.conversationId;
  return true;
};

type CommandResult = { code: number | null; stdout: string; stderr: string };

const runCommand = async (
  command: string,
  args: readonly string[],
  stdin: string,
): Promise<CommandResult> =>
  await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      resolve({ code: null, stdout: "", stderr: "" });
      return;
    }
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout: "", stderr: "" });
    }, COMMAND_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", () => finish({ code: null, stdout: "", stderr: "" }));
    child.on("close", (code) => finish({ code, stdout, stderr }));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(stdin);
  });

/** "missing" only when the store confirms there is no such item; anything else it can't answer is "failed". */
type PayloadRead = { kind: "ok"; payload: string } | { kind: "missing" } | { kind: "failed" };

const KEYCHAIN_ITEM_NOT_FOUND = 44;

const keychainQuote = (value: string): string =>
  `"${value.replace(/["\\]/g, "")}"`;

const keychainAccount = (id: string, chunk: number): string =>
  chunk === 0 ? id : `${id}#${chunk}`;

const chunkPayload = (payload: string): string[] => {
  const chunks: string[] = [];
  for (let start = 0; start < payload.length; start += KEYCHAIN_CHUNK_BYTES) {
    chunks.push(payload.slice(start, start + KEYCHAIN_CHUNK_BYTES));
  }
  return chunks.length > 0 ? chunks : [""];
};

let loginKeychainPath: string[] | null = null;

const loginKeychain = (): string[] => {
  if (loginKeychainPath) return loginKeychainPath;
  try {
    const candidate = path.join(
      os.userInfo().homedir,
      "Library",
      "Keychains",
      "login.keychain-db",
    );
    loginKeychainPath = fs.existsSync(candidate) ? [candidate] : [];
  } catch {
    loginKeychainPath = [];
  }
  return loginKeychainPath;
};

const macKeychain = {
  async write(id: string, label: string, payload: string, previousChunks = 0) {
    const chunks = chunkPayload(payload);
    const keychain = loginKeychain().map(keychainQuote).join(" ");
    const lines = chunks.map(
      (chunk, index) =>
        `add-generic-password -U -s ${keychainQuote(KEYCHAIN_SERVICE)} -a ${keychainQuote(keychainAccount(id, index))} -l ${keychainQuote(`Stella: ${label}`)} -X ${Buffer.from(chunk, "utf-8").toString("hex")} ${keychain}`.trimEnd(),
    );
    const result = await runCommand("/usr/bin/security", ["-i"], `${lines.join("\n")}\n`);
    if (result.code !== 0) return null;
    for (let index = chunks.length; index < previousChunks; index += 1) {
      await runCommand(
        "/usr/bin/security",
        ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", keychainAccount(id, index), ...loginKeychain()],
        "",
      );
    }
    return chunks.length;
  },
  async read(id: string, chunks: number): Promise<PayloadRead> {
    let payload = "";
    for (let index = 0; index < Math.max(1, chunks); index += 1) {
      const result = await runCommand(
        "/usr/bin/security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", keychainAccount(id, index), "-w", ...loginKeychain()],
        "",
      );
      // Only a missing first chunk means there's no item; a missing later one leaves a damaged payload.
      if (result.code === KEYCHAIN_ITEM_NOT_FOUND && index === 0) return { kind: "missing" };
      if (result.code !== 0) return { kind: "failed" };
      payload += result.stdout.replace(/\r?\n$/, "");
    }
    return { kind: "ok", payload };
  },
  async remove(id: string, chunks: number) {
    for (let index = 0; index < Math.max(1, chunks); index += 1) {
      await runCommand(
        "/usr/bin/security",
        ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", keychainAccount(id, index), ...loginKeychain()],
        "",
      );
    }
  },
};

const secretServiceAttributes = (id: string) => [
  "application",
  "stella",
  SECRET_SERVICE_ATTRIBUTE,
  id,
];

const linuxSecretService = {
  async write(id: string, label: string, payload: string) {
    const result = await runCommand(
      "secret-tool",
      ["store", `--label=Stella: ${label}`, ...secretServiceAttributes(id)],
      payload,
    );
    if (result.code !== 0) return null;
    const check = await linuxSecretService.read(id);
    return check.kind === "ok" && check.payload === payload ? 1 : null;
  },
  async read(id: string): Promise<PayloadRead> {
    const result = await runCommand(
      "secret-tool",
      ["lookup", ...secretServiceAttributes(id)],
      "",
    );
    if (result.code === 0 && result.stdout) return { kind: "ok", payload: result.stdout };
    // secret-tool exits 1 silently when nothing matches; a keyring it can't reach or unlock says why on stderr.
    if ((result.code === 0 || result.code === 1) && !result.stderr.trim()) return { kind: "missing" };
    return { kind: "failed" };
  },
  async remove(id: string) {
    await runCommand("secret-tool", ["clear", ...secretServiceAttributes(id)], "");
  },
};

const fileScope = (id: string) => `${FILE_SCOPE_PREFIX}:${id}`;

const encodePayload = (values: Record<string, string>): string =>
  Buffer.from(JSON.stringify(values), "utf-8").toString("base64");

const decodePayload = (payload: string | null): Record<string, string> | null => {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64").toString("utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return null;
  }
};

const newHandle = () => `${USER_ASK_SECRET_HANDLE_PREFIX}${randomUUID()}`;

export type SavedValuesChange =
  | { kind: "saved"; id: string }
  | { kind: "removed"; ids: string[]; at: number };

export class SavedSecureValues {
  private readonly getDir: () => string | null;
  private readonly listeners = new Set<(change: SavedValuesChange) => void>();
  private readonly fresh = new Map<string, FreshValue>();
  private readonly expired = new Set<string>();
  private ready: Promise<void> | null = null;
  private readyDir: string | null = null;
  private commits: Promise<unknown> = Promise.resolve();

  constructor(getDir: () => string | null) {
    this.getDir = getDir;
  }

  onChange(listener: (change: SavedValuesChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: SavedValuesChange) {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {}
    }
  }

  private indexPath(dir: string) {
    return path.join(dir, INDEX_FILE);
  }

  /**
   * The index as it is on disk. Only a missing file is an empty index: a file that can't be read, or
   * that holds something other than a version 1 index, throws so no change is written over it. A
   * damaged file counts as read once private-fs has kept its bytes beside it.
   */
  private loadIndex(dir: string): IndexFile {
    let read: ReturnType<typeof readPrivateJsonFileSync>;
    try {
      read = readPrivateJsonFileSync(this.indexPath(dir));
    } catch (error) {
      console.warn("[saved-values] Could not read the index:", (error as Error).message);
      throw new Error("Stella couldn't read your saved values, so it left them as they are. Try again.");
    }
    if (read.kind === "missing") return { version: 1, entries: {} };
    if (read.kind === "damaged" && read.recovered === undefined) {
      if (read.damagedCopy) return { version: 1, entries: {} };
      throw new Error("Stella couldn't read your saved values, so it left them as they are. Try again.");
    }
    const parsed = (read.kind === "ok" ? read.value : read.recovered) as Partial<IndexFile> | undefined;
    if (
      parsed?.version === 1 &&
      parsed.entries &&
      typeof parsed.entries === "object" &&
      !Array.isArray(parsed.entries)
    ) {
      return parsed as IndexFile;
    }
    throw new Error("Your saved values are in a format this version of Stella can't change, so it left them as they are.");
  }

  /** For lookups only: an index that can't be read shows as empty and is never written back. */
  private readIndex(dir: string): IndexFile {
    try {
      return this.loadIndex(dir);
    } catch (error) {
      console.warn("[saved-values]", (error as Error).message);
      return { version: 1, entries: {} };
    }
  }

  /**
   * Every change to saved values, local or from sync, runs here one at a time against the index as
   * it is now, so a slow keystore call in one never lets it publish an older copy over another.
   */
  private async commit<T>(change: (dir: string) => Promise<T>, dir?: string): Promise<T | null> {
    const target = dir ?? (await this.ensureReady());
    if (!target) return null;
    const run = this.commits.then(() => change(target));
    this.commits = run.catch(() => undefined);
    return await run;
  }

  private writeIndex(dir: string, index: IndexFile) {
    const filePath = this.indexPath(dir);
    if (Object.keys(index.entries).length === 0) {
      fs.rmSync(filePath, { force: true });
      return;
    }
    writePrivateFileSync(filePath, JSON.stringify(index, null, 2));
  }

  private async ensureReady(): Promise<string | null> {
    const dir = this.getDir();
    if (!dir) return null;
    if (!this.ready || this.readyDir !== dir) {
      this.readyDir = dir;
      const ready = this.migrateLegacy(dir).then(
        (done) => {
          if (!done && this.ready === ready) this.ready = null;
        },
        () => {
          if (this.ready === ready) this.ready = null;
        },
      );
      this.ready = ready;
    }
    await this.ready;
    return dir;
  }

  /**
   * Copies the old one-value-per-handle file into the index. The old file is deleted only once every
   * value in it is in the index; one it can't open yet (a locked keystore) keeps the file for the next
   * try, and values already copied (their handle is in the index) aren't copied twice.
   */
  private async migrateLegacy(dir: string): Promise<boolean> {
    const legacyPath = path.join(dir, LEGACY_FILE);
    let legacy: Record<string, Record<string, unknown>> | null = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(legacyPath, "utf-8"));
      if (parsed?.version === 1 && parsed.secrets && typeof parsed.secrets === "object") {
        legacy = parsed.secrets;
      }
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
    }
    if (!legacy) return true;
    const left: Record<string, Record<string, unknown>> = {};
    for (const [handle, entry] of Object.entries(legacy)) {
      if (typeof entry?.valueProtected !== "string") continue;
      const read = readProtectedValue(`${LEGACY_SCOPE_PREFIX}:${handle}`, entry.valueProtected);
      if (!read.ok) {
        left[handle] = entry;
        continue;
      }
      const fieldId = typeof entry.fieldId === "string" && entry.fieldId ? entry.fieldId : "value";
      const fieldLabel = typeof entry.label === "string" && entry.label ? entry.label : fieldId;
      const createdAt = typeof entry.createdAt === "number" ? entry.createdAt : Date.now();
      await this.commit(async () => {
        const copied = Object.values(this.loadIndex(dir).entries).some((saved) =>
          saved.fields.some((field) => field.handle === handle),
        );
        if (copied) return;
        await this.writeEntry(dir, {
          existing: null,
          service: "",
          account: "",
          label: fieldLabel,
          fields: [{ id: fieldId, label: fieldLabel, type: "secret", sensitive: true, handle }],
          values: { [fieldId]: read.value },
          createdAt,
        });
      }, dir);
    }
    if (Object.keys(left).length === 0) {
      fs.rmSync(legacyPath, { force: true });
      return true;
    }
    if (Object.keys(left).length < Object.keys(legacy).length) {
      // What was copied leaves the old file, so a value deleted later isn't copied back on the next try.
      writePrivateFileSync(legacyPath, JSON.stringify({ version: 1, secrets: left }));
    }
    return false;
  }

  private async storeKinds(): Promise<SecureValueStoreKind[]> {
    if (process.env.STELLA_SAVED_VALUES_STORE === "protected_file") {
      return ["protected_file"];
    }
    if (process.platform === "darwin") return ["keychain", "protected_file"];
    if (process.platform === "linux") return ["secret_service", "protected_file"];
    return ["protected_file"];
  }

  private async writePayload(
    entry: SavedEntry,
    payload: string,
  ): Promise<Pick<SavedEntry, "store" | "chunks" | "valueProtected">> {
    for (const kind of await this.storeKinds()) {
      if (kind === "keychain") {
        const chunks = await macKeychain.write(
          entry.id,
          entry.label,
          payload,
          entry.store === "keychain" ? (entry.chunks ?? 1) : 0,
        );
        if (chunks !== null) return { store: "keychain", chunks };
        continue;
      }
      if (kind === "secret_service") {
        const written = await linuxSecretService.write(entry.id, entry.label, payload);
        if (written !== null) return { store: "secret_service" };
        continue;
      }
      return {
        store: "protected_file",
        valueProtected: protectValue(fileScope(entry.id), payload),
      };
    }
    throw new Error("This computer has no secure store for that value.");
  }

  private async readPayload(entry: SavedEntry): Promise<PayloadRead> {
    if (entry.store === "keychain") return await macKeychain.read(entry.id, entry.chunks ?? 1);
    if (entry.store === "secret_service") return await linuxSecretService.read(entry.id);
    if (typeof entry.valueProtected !== "string") return { kind: "missing" };
    const read = readProtectedValue(fileScope(entry.id), entry.valueProtected);
    return read.ok ? { kind: "ok", payload: read.value } : { kind: "failed" };
  }

  private async removePayload(entry: SavedEntry) {
    if (entry.store === "keychain") await macKeychain.remove(entry.id, entry.chunks ?? 1);
    if (entry.store === "secret_service") await linuxSecretService.remove(entry.id);
  }

  private async writeEntry(
    dir: string,
    input: {
      existing: SavedEntry | null;
      service: string;
      account: string;
      label: string;
      fields: SavedField[];
      values: Record<string, string>;
      createdAt?: number;
    },
  ): Promise<SavedEntry> {
    const now = serverNow();
    const base: SavedEntry = input.existing
      ? {
          ...input.existing,
          service: input.service || input.existing.service,
          account: input.account || input.existing.account,
          label: input.existing.label,
          fields: input.fields,
          updatedAt: Math.max(now, input.existing.updatedAt + 1),
        }
      : {
          id: randomUUID(),
          service: input.service,
          account: input.account,
          label: input.label,
          fields: input.fields,
          store: "protected_file",
          createdAt: input.createdAt ?? now,
          updatedAt: input.createdAt ?? now,
        };
    const placed = await this.writePayload(base, encodePayload(input.values));
    if (input.existing && input.existing.store !== placed.store) {
      await this.removePayload(input.existing);
    }
    const { chunks: _chunks, valueProtected: _valueProtected, ...rest } = base;
    const entry: SavedEntry = { ...rest, ...placed };
    const index = this.loadIndex(dir);
    index.entries[entry.id] = entry;
    this.writeIndex(dir, index);
    return entry;
  }

  async list(): Promise<UserAskStoredSecureValue[]> {
    const dir = await this.ensureReady();
    if (!dir) return [];
    return Object.values(this.readIndex(dir).entries)
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        service: entry.service,
        account: entry.account,
        fieldLabels: entry.fields.map((field) => field.label),
        store: entry.store,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        ...(entry.lastUsedAt ? { lastUsedAt: entry.lastUsedAt } : {}),
      }))
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  async findMatches(service: string, account: string): Promise<SavedEntry[]> {
    return (await this.findCandidates(service, account)).exact;
  }

  async findCandidates(
    service: string,
    account: string,
  ): Promise<{ exact: SavedEntry[]; close: SavedEntry[] }> {
    const dir = await this.ensureReady();
    if (!dir || !savedValueKey(service)) return { exact: [], close: [] };
    const accountKey = account.trim().toLowerCase();
    const exact: SavedEntry[] = [];
    const close: SavedEntry[] = [];
    const entries = Object.values(this.readIndex(dir).entries)
      .filter((entry) => !accountKey || entry.account.trim().toLowerCase() === accountKey)
      .sort((left, right) => right.updatedAt - left.updatedAt);
    for (const entry of entries) {
      const match = savedServiceMatch(entry.service, service);
      if (match === "exact") exact.push(entry);
      else if (match === "close") close.push(entry);
    }
    return { exact, close };
  }

  async get(id: string): Promise<SavedEntry | null> {
    const dir = await this.ensureReady();
    return dir ? (this.readIndex(dir).entries[id] ?? null) : null;
  }

  async readValues(entry: SavedEntry): Promise<Record<string, string> | null> {
    const read = await this.readPayload(entry);
    return read.kind === "ok" ? decodePayload(read.payload) : null;
  }

  async save(input: {
    existingId?: string;
    service: string;
    account: string;
    fields: readonly { field: UserAskField; value: string }[];
  }): Promise<{ entry: SavedEntry; handles: Record<string, string> }> {
    const saved = await this.commit((dir) => this.saveNow(dir, input));
    if (!saved) throw new Error("This computer has no secure store for that value.");
    this.emit({ kind: "saved", id: saved.entry.id });
    return saved;
  }

  private async saveNow(
    dir: string,
    input: {
      existingId?: string;
      service: string;
      account: string;
      fields: readonly { field: UserAskField; value: string }[];
    },
  ): Promise<{ entry: SavedEntry; handles: Record<string, string> }> {
    const service = normalizeSavedValuePart(input.service);
    const account = normalizeSavedValuePart(input.account);
    const current = this.loadIndex(dir);
    const existing = input.existingId ? (current.entries[input.existingId] ?? null) : null;
    const fields: SavedField[] = existing
      ? existing.fields.map((field) => ({ ...field }))
      : [];
    const previous = matchSavedFields(
      fields,
      input.fields.map(({ field }) => field),
    );
    const values: Record<string, string> = {};
    const replaced = new Set([...previous.values()].map((field) => field.id));
    if (existing && fields.some((field) => !replaced.has(field.id))) {
      const read = await this.readPayload(existing);
      const previousValues = read.kind === "ok" ? decodePayload(read.payload) : read.kind === "missing" ? {} : null;
      if (!previousValues) {
        throw new Error(
          `Stella couldn't read the saved ${existing.label} from this computer's keystore, so it left it unchanged. Try again.`,
        );
      }
      for (const field of fields) {
        if (field.id in previousValues) values[field.id] = previousValues[field.id]!;
      }
    }
    const placed = new Map<string, SavedField>();
    for (const { field, value } of input.fields) {
      const current = previous.get(field.id) ?? null;
      const stored: SavedField = {
        id: current?.id ?? field.id,
        label: field.label,
        type: field.type,
        sensitive: field.sensitive,
        ...(field.sensitive ? { handle: current?.handle ?? newHandle() } : {}),
      };
      if (current) {
        fields[fields.indexOf(current)] = stored;
      } else {
        while (fields.some((other) => other.id === stored.id)) {
          stored.id = `${stored.id}_${fields.length + 1}`;
        }
        fields.push(stored);
      }
      placed.set(field.id, stored);
      values[stored.id] = value;
    }
    const entry = await this.writeEntry(dir, {
      existing,
      service,
      account,
      label: savedValueLabel(service, account) || fields[0]?.label || "Saved value",
      fields,
      values,
    });
    const handles: Record<string, string> = {};
    for (const { field } of input.fields) {
      const stored = placed.get(field.id);
      if (field.sensitive && stored?.handle) handles[field.id] = stored.handle;
    }
    return { entry, handles };
  }

  rememberFresh(value: string, label: string, owner: SecureValueOwner): string {
    this.sweepFresh();
    const now = steadyNow();
    const handle = newHandle();
    this.fresh.set(handle, {
      value,
      label,
      createdAt: now,
      expiresAt: now + FRESH_VALUE_TTL_MS,
      owner: {
        ...(owner.threadId ? { threadId: owner.threadId } : {}),
        ...(owner.conversationId ? { conversationId: owner.conversationId } : {}),
      },
    });
    return handle;
  }

  freshExpiresAt(handle: string): number | undefined {
    const fresh = this.fresh.get(handle);
    return fresh && freshUntil(fresh);
  }

  private sweepFresh(now = steadyNow()) {
    for (const [handle, entry] of this.fresh) {
      if (now >= entry.expiresAt) {
        this.fresh.delete(handle);
        this.expired.add(handle);
      }
    }
  }

  private async locate(handle: string): Promise<{ dir: string; entry: SavedEntry; field: SavedField } | null> {
    const dir = await this.ensureReady();
    if (!dir) return null;
    for (const entry of Object.values(this.readIndex(dir).entries)) {
      const field = entry.fields.find((candidate) => candidate.handle === handle);
      if (field) return { dir, entry, field };
    }
    return null;
  }

  async resolve(
    handle: string,
    requester: SecureValueOwner,
  ): Promise<SecureValueResolution> {
    this.sweepFresh();
    const fresh = this.fresh.get(handle);
    if (fresh) {
      if (!ownedBy(fresh.owner, requester)) return { ok: false, reason: "other_task" };
      return {
        ok: true,
        value: fresh.value,
        label: fresh.label,
        fresh: true,
        expiresAt: freshUntil(fresh),
      };
    }
    if (this.expired.has(handle)) return { ok: false, reason: "expired" };
    const found = await this.locate(handle);
    if (!found) return { ok: false, reason: "missing" };
    const values = await this.readValues(found.entry);
    const value = values?.[found.field.id];
    if (typeof value !== "string") return { ok: false, reason: "missing" };
    void this.touch(found.dir, found.entry.id);
    return { ok: true, value, label: found.field.label, fresh: false };
  }

  async take(handle: string): Promise<string | null> {
    const fresh = this.fresh.get(handle);
    if (fresh) {
      this.fresh.delete(handle);
      this.expired.add(handle);
      return steadyNow() < fresh.expiresAt ? fresh.value : null;
    }
    const resolved = await this.resolve(handle, {});
    return resolved.ok ? resolved.value : null;
  }

  async issued(handle: string): Promise<boolean> {
    if (this.fresh.has(handle) || this.expired.has(handle)) return true;
    return (await this.locate(handle)) !== null;
  }

  async markUsed(id: string) {
    const dir = await this.ensureReady();
    if (dir) await this.touch(dir, id);
  }

  private async touch(dir: string, id: string) {
    await this.commit(async () => {
      const index = this.loadIndex(dir);
      const entry = index.entries[id];
      if (!entry) return;
      entry.lastUsedAt = Date.now();
      this.writeIndex(dir, index);
    }, dir).catch((error) => console.warn("[saved-values]", (error as Error).message));
  }

  async remove(payload: { id?: string; all?: boolean }): Promise<number> {
    return (await this.commit((dir) => this.removeNow(dir, payload))) ?? 0;
  }

  private async removeNow(dir: string, payload: { id?: string; all?: boolean }): Promise<number> {
    const index = this.loadIndex(dir);
    const targets = payload.all === true
      ? Object.values(index.entries)
      : typeof payload.id === "string" && index.entries[payload.id]
        ? [index.entries[payload.id]!]
        : [];
    for (const entry of targets) {
      await this.removePayload(entry);
      delete index.entries[entry.id];
    }
    if (payload.all === true) {
      for (const handle of this.fresh.keys()) this.expired.add(handle);
      this.fresh.clear();
    }
    if (targets.length > 0) {
      this.writeIndex(dir, index);
      this.emit({ kind: "removed", ids: targets.map((entry) => entry.id), at: serverNow() });
    }
    return targets.length;
  }

  async rename(id: string, label: string): Promise<boolean> {
    const next = normalizeSavedValuePart(label, 120);
    if (!next) return false;
    const renamed = await this.commit(async (dir) => {
      const index = this.loadIndex(dir);
      const entry = index.entries[id];
      if (!entry) return false;
      entry.label = next;
      entry.updatedAt = Math.max(serverNow(), entry.updatedAt + 1);
      this.writeIndex(dir, index);
      return true;
    });
    if (renamed) this.emit({ kind: "saved", id });
    return renamed === true;
  }

  async heads(): Promise<{ id: string; updatedAt: number }[]> {
    const dir = await this.ensureReady();
    return dir
      ? Object.values(this.readIndex(dir).entries).map((entry) => ({ id: entry.id, updatedAt: entry.updatedAt }))
      : [];
  }

  async payloadOf(id: string): Promise<SavedValuePayload | null> {
    const entry = await this.get(id);
    if (!entry) return null;
    const values = await this.readValues(entry);
    if (!values) return null;
    return {
      v: SAVED_VALUES_FORMAT_VERSION,
      id: entry.id,
      service: entry.service,
      account: entry.account,
      label: entry.label,
      fields: entry.fields.map((field) => ({
        id: field.id,
        label: field.label,
        type: field.type,
        sensitive: field.sensitive,
        ...(field.handle ? { handle: field.handle } : {}),
      })),
      values,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  /** Stores a record from sync unless this computer already holds the same or a newer revision of it. */
  async applySynced(payload: SavedValuePayload): Promise<void> {
    await this.commit((dir) => this.applySyncedNow(dir, payload));
  }

  private async applySyncedNow(dir: string, payload: SavedValuePayload): Promise<void> {
    const existing = this.loadIndex(dir).entries[payload.id] ?? null;
    if (existing && existing.updatedAt >= payload.updatedAt) return;
    const base: SavedEntry = {
      id: payload.id,
      service: normalizeSavedValuePart(payload.service),
      account: normalizeSavedValuePart(payload.account),
      label: normalizeSavedValuePart(payload.label, 120) || payload.service || "Saved value",
      fields: payload.fields.map((field) => ({
        id: field.id,
        label: field.label,
        type: field.type,
        sensitive: field.sensitive,
        ...(field.sensitive && field.handle ? { handle: field.handle } : {}),
      })),
      store: existing?.store ?? "protected_file",
      ...(existing?.chunks ? { chunks: existing.chunks } : {}),
      createdAt: payload.createdAt,
      updatedAt: payload.updatedAt,
      ...(existing?.lastUsedAt ? { lastUsedAt: existing.lastUsedAt } : {}),
    };
    const placed = await this.writePayload(base, encodePayload({ ...payload.values }));
    if (existing && existing.store !== placed.store) await this.removePayload(existing);
    const { chunks: _chunks, valueProtected: _valueProtected, ...rest } = base;
    const index = this.loadIndex(dir);
    index.entries[payload.id] = { ...rest, ...placed };
    this.writeIndex(dir, index);
  }

  /** Removes a record sync was told to delete; with `deletedAt`, a copy saved here after that deletion stays. */
  async removeSynced(id: string, deletedAt?: number): Promise<void> {
    await this.commit(async (dir) => {
      const index = this.loadIndex(dir);
      const entry = index.entries[id];
      if (!entry) return;
      if (deletedAt !== undefined && entry.updatedAt > deletedAt) return;
      await this.removePayload(entry);
      delete index.entries[id];
      this.writeIndex(dir, index);
    });
  }

  async valuesKey(): Promise<string> {
    const dir = await this.ensureReady();
    const entries = dir ? Object.values(this.readIndex(dir).entries) : [];
    return [
      ...entries.map((entry) => `${entry.id}:${entry.updatedAt}`),
      ...this.fresh.keys(),
    ]
      .sort()
      .join("\n");
  }

  async readAllValues(): Promise<string[]> {
    const dir = await this.ensureReady();
    const entries = dir ? Object.values(this.readIndex(dir).entries) : [];
    const values: string[] = [];
    for (const entry of entries) {
      const stored = await this.readValues(entry);
      if (!stored) continue;
      for (const field of entry.fields) {
        const value = stored[field.id];
        if (field.sensitive && value) values.push(value);
      }
    }
    this.sweepFresh();
    for (const entry of this.fresh.values()) values.push(entry.value);
    return values;
  }
}
