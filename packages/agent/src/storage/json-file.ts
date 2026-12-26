import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** A virus scanner can hold a file for a moment. */
export const UNREAD_RETRY_MS = [200, 800];

/** Undefined when it isn't there. Throws when it is and can't be read. */
export const readTextFile = async (file: string): Promise<string | undefined> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if (missing(error)) return undefined;
      const wait = UNREAD_RETRY_MS[attempt];
      if (wait === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
};

/** `unread` hears that the file is there but couldn't be read, so its fallback says nothing about what is in it. */
export const readJsonFile = async <T>(
  file: string,
  shape: (value: unknown) => T | undefined,
  fallback: () => T,
  report: (error: unknown) => void,
  unread?: () => void,
): Promise<T> => {
  let text: string | undefined;
  try {
    text = await readTextFile(file);
  } catch (error) {
    report(error);
    unread?.();
  }
  if (text === undefined) return fallback();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const shaped = value === undefined ? undefined : shape(value);
  if (shaped !== undefined) return shaped;
  const aside = `${file}.unreadable-${Date.now()}`;
  const moved = await rename(file, aside).then(() => true, () => false);
  report(
    new Error(
      `${path.basename(file)} could not be read (${text.length} bytes)${moved ? `; kept as ${path.basename(aside)}` : ""} and was started over.`,
    ),
  );
  return fallback();
};

export const writeJsonFile = (file: string, value: unknown): Promise<void> => writeTextFile(file, JSON.stringify(value));

export const writeTextFile = async (file: string, text: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
};

export const plainRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;