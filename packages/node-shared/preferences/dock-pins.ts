import { access, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { readAppIcon } from "@stella/contracts/app-icon";
import { DOCK_LINKS_ROOT, DOCK_LINK_NAME } from "@stella/contracts/drive-hidden-paths";

// Executable bindings NEVER come from Drive. The synced record is a bookmark, not a way
// for another machine (or a shared file) to supply a program, arguments or working directory.
export type DockPin = {
  id: string;
  title: string;
  icon?: string;
  created: number;
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  deviceId?: string;
};
export const pinFolders = (dir: string) =>
  [path.join(dir, "drive", DOCK_LINKS_ROOT), path.join(dir, "dock-local")] as const;

function idOf(value: unknown): string {
  if (typeof value !== "string" || !DOCK_LINK_NAME.test(`${value}.json`))
    throw Error("Use a short lowercase id with letters, numbers and hyphens.");
  return value;
}
function text(value: unknown, max = 4096): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/u.test(value))
    throw Error("Invalid launcher field.");
  return value;
}
function absolute(value: unknown): string {
  const name = text(value);
  if (!path.isAbsolute(name)) throw Error("Use an absolute path, not a shell command.");
  return name;
}
function parse(input: Record<string, unknown>, local: boolean): DockPin {
  const pin: DockPin = {
    id: idOf(input.id),
    title: text(input.title, 100).trim(),
    created: typeof input.created === "number" ? input.created : Date.now(),
  };
  if (input.icon !== undefined) {
    const icon = readAppIcon(input.icon);
    if ("problem" in icon) throw Error(icon.problem);
    pin.icon = icon.svg;
  }
  if (input.url !== undefined) {
    const url = new URL(text(input.url));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw Error("Use a public HTTP(S) URL without credentials.");
    pin.url = url.href;
  }
  if (local && input.command !== undefined) {
    pin.command = absolute(input.command);
    if (input.args !== undefined) {
      if (!Array.isArray(input.args) || input.args.length > 64) throw Error("Expected up to 64 arguments.");
      pin.args = input.args.map((arg) => text(arg));
    }
    if (input.cwd !== undefined) pin.cwd = absolute(input.cwd);
    if (input.deviceId !== undefined) pin.deviceId = text(input.deviceId, 128);
  } else if (!pin.url) throw Error("Provide a command or URL.");
  return pin;
}

async function readFolder(folder: string, local: boolean) {
  if (!(await lstat(folder).catch(() => null))?.isDirectory()) return [];
  const names = await readdir(folder).catch(() => [] as string[]);
  const pins = await Promise.all(
    names
      .filter((name) => DOCK_LINK_NAME.test(name))
      .slice(0, 256)
      .map(async (name) => {
        try {
          const file = path.join(folder, name);
          const info = await lstat(file);
          if (!info.isFile() || info.size > 32768) return;
          const pin = parse(JSON.parse(await readFile(file, "utf8")), local);
          if (`${pin.id}.json` === name) return pin;
        } catch {
          /* An offline or damaged bookmark must not hide the others. */
        }
      }),
  );
  return pins.filter((pin): pin is DockPin => !!pin);
}
export async function dockPins(dir: string) {
  const [web, local] = pinFolders(dir);
  const groups = await Promise.all([readFolder(web, false), readFolder(local, true)]);
  const pins = new Map(groups.flat().map((pin) => [pin.id, pin]));
  return [...pins.values()].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
}
async function save(folder: string, pin: DockPin) {
  const data = JSON.stringify(pin);
  if (Buffer.byteLength(data) > 32768) throw Error("Launcher too large.");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!(await lstat(folder)).isDirectory()) throw Error("Invalid pin folder.");
  const tmp = path.join(folder, `.${randomUUID()}`);
  try {
    await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
    await rename(tmp, path.join(folder, `${pin.id}.json`));
  } finally {
    await rm(tmp, { force: true });
  }
}
export async function removePin(dir: string, id: string) {
  const name = `${idOf(id)}.json`;
  for (const folder of pinFolders(dir)) {
    if ((await lstat(folder).catch(() => null))?.isDirectory()) await rm(path.join(folder, name), { force: true });
  }
}
export async function managePins(dir: string, device: string, input: Record<string, unknown>) {
  const pins = await dockPins(dir);
  if (input.action === "list") return { device, pins };
  const id = idOf(input.id);
  if (input.action === "remove") {
    await removePin(dir, id);
    return { removed: id };
  }
  if (input.action !== "pin") throw Error("Use pin, list or remove.");
  const old = pins.find((pin) => pin.id === id);
  if (!old && pins.length >= 256) throw Error("Remove a launcher first.");
  if (
    input.command === undefined &&
    (input.args !== undefined || input.cwd !== undefined || input.deviceId !== undefined)
  )
    throw Error("Arguments, working directory and device apply only to a command.");
  const pin = parse({ ...input, created: old?.created }, true);
  const [web, local] = pinFolders(dir);
  if (pin.command) {
    if (pin.deviceId && device !== pin.deviceId) throw Error("Pin a program on the computer that runs it.");
    await access(pin.command, constants.X_OK);
    const target = await stat(pin.command);
    if (
      !target.isFile() &&
      !(process.platform === "darwin" && target.isDirectory() && pin.command.toLowerCase().endsWith(".app"))
    )
      throw Error("Choose a program or an app bundle.");
    if (pin.cwd && !(await stat(pin.cwd)).isDirectory()) throw Error("Invalid working directory.");
    await save(local, pin);
  }
  if (pin.url) await save(web, parse({ ...pin }, false));
  else if (old?.url) await rm(path.join(web, `${id}.json`), { force: true });
  if (!pin.command && old?.command) await rm(path.join(local, `${id}.json`), { force: true });
  return { pin };
}
