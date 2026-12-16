import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

type DesktopEntry = { file: string; name: string; exec: string };
export type InstalledApp = { name: string; path: string };

const run = (cmd: string, args: string[]): Promise<string> =>
  new Promise((resolve) => execFile(cmd, args, { timeout: 2_000 }, (error, stdout) => resolve(error ? "" : stdout.trim())));

const readText = (file: string): Promise<string> => fs.readFile(file, "utf8").catch(() => "");

const dataDirs = (): string[] => [
  process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share"),
  ...(process.env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":").filter(Boolean),
];

const configDirs = (): string[] => [
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
  ...(process.env.XDG_CONFIG_DIRS || "/etc/xdg").split(":").filter(Boolean),
];

const groupsOf = (text: string): Map<string, Map<string, string>> => {
  const groups = new Map<string, Map<string, string>>();
  let group: Map<string, string> | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const name = line.slice(1, -1);
      group = groups.get(name) ?? new Map();
      groups.set(name, group);
      continue;
    }
    const at = line.indexOf("=");
    if (at > 0 && group && !group.has(line.slice(0, at).trim())) group.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return groups;
};

const idsOf = (value: string | undefined): string[] => (value ?? "").split(";").map((id) => id.trim()).filter(Boolean);

/** The file's MIME type, then the broader ones it also is (a script is also plain text). */
const mimeTypesOf = async (filePath: string): Promise<string[]> => {
  const mime = (await run("xdg-mime", ["query", "filetype", filePath])).split(";")[0]!.trim();
  if (!mime) return [];
  const parents = new Map<string, string[]>();
  for (const text of await Promise.all(dataDirs().map((dir) => readText(path.join(dir, "mime/subclasses"))))) {
    for (const line of text.split("\n")) {
      const [child, parent] = line.trim().split(/\s+/);
      if (child && parent) parents.set(child, [...(parents.get(child) ?? []), parent]);
    }
  }
  const types = [mime];
  for (let i = 0; i < types.length; i += 1) for (const parent of parents.get(types[i]!) ?? []) if (!types.includes(parent)) types.push(parent);
  if (mime.startsWith("text/") && !types.includes("text/plain")) types.push("text/plain");
  return types;
};

const readEntry = async (id: string): Promise<DesktopEntry | null> => {
  for (const dir of dataDirs()) {
    const base = path.join(dir, "applications");
    // `kde-org.foo.desktop` may be `kde/org.foo.desktop` on disk.
    for (const file of [path.join(base, id), path.join(base, id.replace("-", "/"))]) {
      const entry = groupsOf(await readText(file)).get("Desktop Entry");
      if (!entry) continue;
      const on = (key: string) => entry.get(key) === "true";
      const exec = entry.get("Exec");
      if (!exec || on("Hidden") || on("NoDisplay") || on("Terminal")) return null;
      const locale = (process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "").split(".")[0]!;
      const name = entry.get(`Name[${locale}]`) ?? entry.get(`Name[${locale.split("_")[0]}]`) ?? entry.get("Name");
      return name ? { file, name, exec } : null;
    }
  }
  return null;
};

/** The apps the desktop lists for a file (freedesktop MIME associations), its default app first. */
export const linuxAppsFor = async (filePath: string): Promise<InstalledApp[]> => {
  const types = await mimeTypesOf(filePath);
  if (types.length === 0) return [];
  const desktops = (process.env.XDG_CURRENT_DESKTOP ?? "").toLowerCase().split(":").filter(Boolean);
  const listFiles = [...configDirs(), ...dataDirs().map((dir) => path.join(dir, "applications"))]
    .flatMap((dir) => [...desktops.map((desktop) => path.join(dir, `${desktop}-mimeapps.list`)), path.join(dir, "mimeapps.list")]);
  const [lists, caches] = await Promise.all([
    Promise.all(listFiles.map(async (file) => groupsOf(await readText(file)))),
    Promise.all(dataDirs().map(async (dir) => groupsOf(await readText(path.join(dir, "applications/mimeinfo.cache"))))),
  ]);
  const named = (group: string, type: string) => lists.flatMap((list) => idsOf(list.get(group)?.get(type)));
  const ids: string[] = [];
  for (const type of types) {
    const removed = new Set(named("Removed Associations", type));
    const found = [
      ...named("Default Applications", type),
      ...named("Added Associations", type),
      ...caches.flatMap((cache) => idsOf(cache.get("MIME Cache")?.get(type))),
    ];
    for (const id of found) if (!removed.has(id) && !ids.includes(id)) ids.push(id);
  }
  const apps: InstalledApp[] = [];
  for (const entry of await Promise.all(ids.map(readEntry))) {
    if (entry && !apps.some((app) => app.name === entry.name)) apps.push({ name: entry.name, path: entry.file });
  }
  return apps;
};

/** A desktop entry's `Exec` as a command line (Desktop Entry Specification, "The Exec key"). */
export const execArgs = (entry: DesktopEntry, filePath: string): string[] => {
  const words = [...entry.exec.matchAll(/"((?:\\.|[^"\\])*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]!));
  const url = `file://${filePath.split("/").map(encodeURIComponent).join("/")}`;
  let placed = false;
  const args = words.flatMap((word) => {
    if (/^%[icDdNnvm]$/.test(word)) return word === "%c" ? [entry.name] : [];
    return [word.replace(/%([fFuUk%])/g, (_, code: string) => {
      if (code === "%") return "%";
      if (code === "k") return entry.file;
      placed = true;
      return code === "f" || code === "F" ? filePath : url;
    })];
  });
  return placed ? args : [...args, filePath];
};

export const openWithLinuxApp = async (desktopFile: string, filePath: string): Promise<string | null> => {
  const entry = groupsOf(await readText(desktopFile)).get("Desktop Entry");
  const exec = entry?.get("Exec");
  if (!entry || !exec) return `${path.basename(desktopFile)} is gone.`;
  const [cmd, ...args] = execArgs({ file: desktopFile, name: entry.get("Name") ?? "", exec }, filePath);
  return await new Promise((resolve) => {
    const child = spawn(cmd!, args, { detached: true, stdio: "ignore", cwd: os.homedir() });
    child.on("error", (error) => resolve(error.message));
    child.on("spawn", () => { child.unref(); resolve(null); });
  });
};
