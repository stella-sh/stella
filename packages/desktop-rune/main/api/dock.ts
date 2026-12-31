import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { unwatchFile, watchFile } from "node:fs";
import { homedir } from "node:os";
import { dockPins, pinFolders, removePin, type DockPin } from "@stella/node-shared/preferences/dock-pins";
import { BrowserWindow, shell } from "../../host/platform/index.ts";
import type { ExternalLinkService } from "../services/external-link-service";
import { fromWindow, subscribe } from "./define";
import { dockChanged } from "./events";

function start(pin: DockPin, command: string): Promise<void> {
  const bundle = process.platform === "darwin" && command.toLowerCase().endsWith(".app");
  const args = pin.args ?? [];
  // Leave the host's working directory, pipes and private runtime configuration behind.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(STELLA_|BUN_|NODE_OPTIONS|ELECTRON_)/i.test(key)),
  );
  return new Promise((resolve, reject) => {
    const child = spawn(bundle ? "/usr/bin/open" : command, bundle ? [command, "--args", ...args] : args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      cwd: pin.cwd ?? homedir(),
      env,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

export function dockApi(options: {
  getStellaAppDir(): string | null | undefined;
  getDeviceId(): string | null | undefined;
  loadDeviceId(): Promise<string | null | undefined>;
  externalLinkService: ExternalLinkService;
}) {
  const changed = () => dockChanged.broadcast(BrowserWindow.getAllWindows());
  let watching: string | undefined;
  let lastLaunch = { id: "", at: -Infinity };
  const directory = () => {
    const dir = options.getStellaAppDir();
    if (!dir) throw Error("Desktop not ready");
    if (watching !== dir) {
      if (watching) for (const folder of pinFolders(watching)) unwatchFile(folder, changed);
      watching = dir;
      for (const folder of pinFolders(dir)) watchFile(folder, { persistent: false, interval: 1200 }, changed);
    }
    return dir;
  };
  const pins = async () => {
    const all = await dockPins(directory());
    const device = all.some((pin) => pin.deviceId) ? (options.getDeviceId() ?? (await options.loadDeviceId())) : null;
    return all
      .map((pin) => (pin.deviceId && pin.deviceId !== device ? { ...pin, command: undefined } : pin))
      .filter((pin) => pin.command || pin.url);
  };
  return {
    onDockChanged: subscribe(dockChanged),
    listDockPins: async () => (await pins()).map(({ id, title, icon, command }) => ({ id, title, icon, native: !!command })),
    removeDockPin: async (id: string) => {
      await removePin(directory(), id);
      changed();
    },
    // The renderer can only choose an existing pin by id. Re-resolve on every click.
    openDockPin: fromWindow(async (caller, id: string) => {
      const pin = (await pins()).find((item) => item.id === id);
      const links = options.externalLinkService;
      if (!pin) return false;
      const now = performance.now();
      if (lastLaunch.id === id && now - lastLaunch.at < 350) return true;
      lastLaunch = { id, at: now };
      if (pin.command) {
        try {
          await access(pin.command);
          await start(pin, pin.command);
          return true;
        } catch {
          /* An uninstalled app may still have a web version. */
        }
      }
      const url = pin.url && links.normalizeExternalHttpUrl(pin.url);
      if (!url || !links.consumeExternalOpenBudget(caller.sender.id)) return false;
      await shell.openExternal(url);
      return true;
    }),
  };
}
