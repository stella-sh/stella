import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

export const readJsonFile = async <T>(
  file: string,
  shape: (value: unknown) => T | undefined,
  fallback: () => T,
  report: (error: unknown) => void,
): Promise<T> => {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (!missing(error)) report(error);
    return fallback();
  }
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

export const writeJsonFile = async (file: string, value: unknown): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value));
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
};

export const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;

export const plainRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;