import fs from "node:fs";
import path from "node:path";
import { DESKTOP_HOSTED_SERVER_ID } from "@stella/contracts/desktop/self-host";
import { app } from "../../host/platform/index.ts";
import { launcherServerId } from "./auth-service.js";

/**
 * Chats, Views, files and Memory kept on this computer belong to the server they were made on, and never go to an
 * account on another one by themselves.
 */
export const currentServer = (): string => launcherServerId() ?? DESKTOP_HOSTED_SERVER_ID;

/** Not a server's id: made on several servers, or nobody knows on which. */
export const UNKNOWN_SERVER = "?";

/** Where content from before servers were noted was made: Stella's cloud, unless this install has or had its own server. */
export const serverOfOlderContent = (): string => {
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  const ownServer =
    launcherServerId() !== null ||
    (root && fs.existsSync(path.join(root, "server.json"))) ||
    fs.existsSync(path.join(app.getPath("userData"), "servers"));
  return ownServer ? UNKNOWN_SERVER : DESKTOP_HOSTED_SERVER_ID;
};

const SERVERS_FILE = ".content-servers.json";
type Kept = "memory" | "skills";

const readServers = (stellaDataDir: string): Record<Kept, string> => {
  let saved: Partial<Record<Kept, unknown>> = {};
  try {
    saved = JSON.parse(fs.readFileSync(path.join(stellaDataDir, SERVERS_FILE), "utf8")) ?? {};
  } catch {
    // Not written yet, or unreadable.
  }
  const of = (kept: Kept) => {
    const server = saved[kept];
    return typeof server === "string" ? server : serverOfOlderContent();
  };
  return { memory: of("memory"), skills: of("skills") };
};

const writeServers = (stellaDataDir: string, servers: Record<Kept, string>): void => {
  const file = path.join(stellaDataDir, SERVERS_FILE);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(servers)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
};

/** Memory and skills are files anything may change, so from the first start on another server they count as of both. */
export const noteContentServer = (stellaDataDir: string): void => {
  const here = (server: string) => (server === currentServer() ? server : UNKNOWN_SERVER);
  const { memory, skills } = readServers(stellaDataDir);
  const noted = here(memory) === memory && here(skills) === skills && fs.existsSync(path.join(stellaDataDir, SERVERS_FILE));
  if (noted) return;
  try {
    writeServers(stellaDataDir, { memory: here(memory), skills: here(skills) });
  } catch (error) {
    console.warn("[content-server] Couldn't note the server this computer is on.", error);
  }
};

export const isFromThisServer = (stellaDataDir: string, kept: Kept): boolean =>
  readServers(stellaDataDir)[kept] === currentServer();

/** The person agreed (or there is nothing to ask about): it counts as made on this server. */
export const keepForThisServer = (stellaDataDir: string, kept: Kept): void =>
  writeServers(stellaDataDir, { ...readServers(stellaDataDir), [kept]: currentServer() });
