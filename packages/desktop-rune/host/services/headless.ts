// Runs the host's services without an engine or UI: main's services on the platform, the runtime
// worker, and the app window's desktop API on a local control port. For scripted checks
// (sign-in, chat) and memory measurements.

import "./stdio";
import "./bun-guard";

const { bootMain } = await import("./main-boot");
const { firstAppWindow, desktopApiFor } = await import("./desktop-api");
const { startControlServer } = await import("./control");

await bootMain({ exit: (code) => process.exit(code) });
const win = await firstAppWindow();
const api = desktopApiFor(win.webContents);
console.error(`[headless] app window ${win.hostId} (${win.webContents.getURL()})`);
startControlServer({ api, port: Number(process.env.STELLA_RUNE_CTL_PORT ?? 0) });
