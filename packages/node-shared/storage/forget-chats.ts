import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * "Also remove your chat from this computer": which chats still have to go. Written before the first file goes and read
 * by the runtime as it starts, before it opens any chat, so a removal that was cut short or refused is finished then.
 */
export const forgetChatsFile = (dataDir: string) => path.join(dataDir, "agent", "forget-chats.json");

const isLocal = (conversationId: string) => conversationId.startsWith("local_");

const readJson = async (file: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    return undefined;
  }
};

export const readForgottenChats = async (dataDir: string): Promise<string[]> => {
  const ids = await readJson(forgetChatsFile(dataDir));
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id !== "" && !isLocal(id)) : [];
};

export const writeForgottenChats = async (dataDir: string, ids: readonly string[]): Promise<void> => {
  const file = forgetChatsFile(dataDir);
  if (ids.length === 0) return await rm(file, { force: true });
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(ids));
  await rename(`${file}.tmp`, file);
};

/** Notes the chats that are certainly `account`'s. `unsure`: a chat is here that may be theirs, and stays. */
export const forgetChatsOf = async (dataDir: string, account: string | null): Promise<{ noted: number; unsure: boolean }> => {
  const directory = path.join(dataDir, "agent");
  const owners = ((await readJson(path.join(directory, "owners.json"))) ?? {}) as Record<
    string,
    { owner?: unknown; not?: Record<string, unknown> } | null
  >;
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  const here = names.filter((name) => name.endsWith(".sqlite") && !isLocal(name)).map((name) => name.slice(0, -".sqlite".length));
  const owned = account ? Object.keys(owners).filter((id) => !isLocal(id) && owners[id]?.owner === account) : [];
  if (owned.length > 0) await writeForgottenChats(dataDir, [...new Set([...(await readForgottenChats(dataDir)), ...owned])]);
  return {
    noted: owned.length,
    unsure: here.some((id) => typeof owners[id]?.owner !== "string" && !(account && owners[id]?.not?.[account])),
  };
};