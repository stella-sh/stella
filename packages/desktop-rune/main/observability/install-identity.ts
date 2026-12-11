import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export type InstallIdentityState = "kept" | "new" | "adopted" | "replaced";
export type InstallIdentity = { installId: string; state: InstallIdentityState };

export const INSTALL_ID_FILE = "install-id";
const LEGACY_FILE = "anonymous-counts.json";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SETTLE_MS = 30_000;

type Found =
  | { kind: "id"; installId: string }
  | { kind: "missing" }
  | { kind: "damaged" }
  | { kind: "unknown" };

const settledWithout = async (file: string): Promise<Found> => {
  const age = await stat(file).then((info) => Date.now() - info.mtimeMs, () => null);
  return age !== null && age >= SETTLE_MS ? { kind: "damaged" } : { kind: "unknown" };
};

const readText = async (file: string): Promise<string | Found> => {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "missing" } : { kind: "unknown" };
  }
};

const readCanonical = async (file: string): Promise<Found> => {
  const text = await readText(file);
  if (typeof text !== "string") return text;
  const id = text.trim();
  return UUID_V4.test(id) ? { kind: "id", installId: id } : settledWithout(file);
};

const readLegacy = async (file: string): Promise<Found> => {
  const text = await readText(file);
  if (typeof text !== "string") return text;
  let id: unknown;
  try {
    id = (JSON.parse(text) as { installId?: unknown } | null)?.installId;
  } catch {
    return settledWithout(file);
  }
  return typeof id === "string" && UUID_V4.test(id) ? { kind: "id", installId: id } : { kind: "missing" };
};

const LINKLESS = new Set(["EPERM", "ENOTSUP", "EXDEV", "ENOSYS", "EINVAL", "EOPNOTSUPP"]);

const publish = async (file: string, id: string): Promise<boolean> => {
  const body = `${id}\n`;
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, body, { mode: 0o600 });
    try {
      // A hard link never replaces what is there.
      await link(temporary, file);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? "";
      if (code === "EEXIST") return false;
      if (!LINKLESS.has(code)) throw error;
    }
    // No hard links on this volume (FAT, some network shares): create it exclusively instead.
    const handle = await open(file, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === "EEXIST") return null;
      throw error;
    });
    if (!handle) return false;
    try {
      await handle.writeFile(body);
      await handle.sync().catch(() => undefined);
    } finally {
      await handle.close();
    }
    return true;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
};

export const readInstallIdentity = async (dataDir: string): Promise<InstallIdentity | null> => {
  const found = await readCanonical(path.join(dataDir, "telemetry", INSTALL_ID_FILE));
  return found.kind === "id" ? { installId: found.installId, state: "kept" } : null;
};

export const ensureInstallIdentity = async (dataDir: string): Promise<InstallIdentity | null> => {
  const folder = path.join(dataDir, "telemetry");
  const file = path.join(folder, INSTALL_ID_FILE);
  try {
    let found = await readCanonical(file);
    if (found.kind === "id") return { installId: found.installId, state: "kept" };
    if (found.kind === "unknown") return null;
    const legacy = await readLegacy(path.join(folder, LEGACY_FILE));
    if (legacy.kind === "unknown") return null;
    const damaged = found.kind === "damaged";
    if (damaged) {
      if ((await readCanonical(file)).kind !== "damaged") return null;
      await rename(file, `${file}.damaged-${Date.now()}`);
      found = await readCanonical(file);
      if (found.kind === "id") return { installId: found.installId, state: "kept" };
      if (found.kind !== "missing") return null;
    }
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const adopt = legacy.kind === "id" ? legacy.installId : null;
    const id = adopt ?? randomUUID();
    if (await publish(file, id)) return { installId: id, state: adopt ? "adopted" : damaged ? "replaced" : "new" };
    const theirs = await readCanonical(file);
    return theirs.kind === "id" ? { installId: theirs.installId, state: "kept" } : null;
  } catch {
    return null;
  }
};
