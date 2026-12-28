/**
 * Live control in a copy of Stella of its own, opened by double-clicking: the copy starts (or is found running), its main
 * window steps aside and the star comes down. The keys it answers with are saved in the copy, never in a file here.
 *
 *   bun scripts/live-control-copy.ts            open it
 *   bun scripts/live-control-copy.ts stop       close it, keeping its settings
 *   bun scripts/live-control-copy.ts shortcuts  Windows: put "Stella Live" and "Close Stella Live" on the desktop
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { closeToOthers } from "./run-dirs";

/** STELLA_LIVE_RUN: another name, for trying this script without the copy the person uses. */
const RUN = process.env.STELLA_LIVE_RUN?.trim() || "stella-live";
const SESSION = path.join(import.meta.dir, "session.ts");
const FOLDER = path.join(homedir(), ".stella-live");
const LOG = path.join(FOLDER, "log.txt");
mkdirSync(FOLDER, { recursive: true });

/** Where the copy lives: outside the folder test copies share, which their starts clean up. On a Mac, stella-live.sh makes it. */
const HOME_OF_COPY = process.platform === "win32" ? path.join(process.env.ProgramData || "C:\\ProgramData", "stella-live") : process.platform === "darwin" && existsSync("/Users/Shared/live") ? "/Users/Shared/live" : undefined;

const env: Record<string, string | undefined> = { ...process.env, STELLA_RUNE_RUN: RUN, STELLA_VERIFY_OWNER_PID: "none", STELLA_RUNE_RUNS_DIR: process.env.STELLA_RUNE_RUNS_DIR?.trim() || HOME_OF_COPY };
for (const name of ["STELLA_TASK_PROCESS_LEDGER", "STELLA_TASK_PROCESS_OWNER", "RUNE_LIVE_CONTROL_ONLY", "RUNE_TEST_MIC_TAPE"]) delete env[name];

// Match the Mac opener: a separate Pro test session for Muse, never the installed app's sign-in.
const muse = process.platform === "win32";
if (muse) {
  env.RUNE_LIVE_MUSE = "1";
  env.RUNE_LIVE_TRACE = "1"; // Local, disclosed in the session card, honoring its off switch.
}

const session = (...args: string[]) => {
  const { stdout, stderr, status } = spawnSync(process.execPath, [SESSION, ...args], { env, encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  appendFileSync(LOG, `${new Date().toISOString()} ${args[0]} ${status}\n${status ? `${stdout}${stderr}\n` : ""}`);
  return { ok: status === 0, stdout };
};
/** Something to read when it doesn't open: nobody is looking at a terminal. */
const tell = (message: string) => {
  if (process.platform !== "win32") return console.error(message);
  spawnSync("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show('${message.replaceAll("'", "''")}', 'Stella Live')`], { windowsHide: true });
};

/**
 * Windows: the copy's folder is this account's alone, since it keeps the keys, and opens only once ready.txt is in it.
 * A folder made here is ready at once; one somebody is still setting up has no ready.txt yet, and nothing starts.
 */
const ready = (): boolean => {
  if (process.platform !== "win32" || !HOME_OF_COPY || env.STELLA_RUNE_RUNS_DIR !== HOME_OF_COPY) return true;
  const mark = path.join(HOME_OF_COPY, "ready.txt");
  const made = !existsSync(HOME_OF_COPY);
  try {
    if (made) mkdirSync(HOME_OF_COPY);
    closeToOthers(HOME_OF_COPY);
    if (made) writeFileSync(mark, "ready\r\n");
  } catch (error) {
    // Left there without ready.txt, it would look like one somebody is setting up. Only ever an empty one goes.
    if (made) try { rmdirSync(HOME_OF_COPY); } catch {}
    appendFileSync(LOG, `${new Date().toISOString()} folder: ${(error as Error).message}\n`);
    tell(`Stella Live didn't start: its folder isn't private. What happened is in ${LOG}`);
    return false;
  }
  if (existsSync(mark)) return true;
  tell("Stella Live is still being set up on this computer, so nothing was started.");
  return false;
};

const OPEN = `
  electron.BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Stella')?.hide();
  // The Stella this computer already runs keeps its dictation shortcut.
  await api.dictation.setShortcut('');
  const state = await api.liveControl.open();
  return state.status;
`;

const open = () => {
  if (!ready()) return;
  const running = session("info");
  if (!running.ok || !(JSON.parse(running.stdout) as { healthy?: boolean }).healthy) {
    const mic = process.env.LIVE_MIC ?? "real";
    const start = () => session("start", "--account", muse ? "pro" : "signed-out", "--show", "--mic", mic, "--speakers", "--keep-data").ok;
    // Windows can hold one of its files for a moment (a virus scan); the second try gets through.
    if (!start() && !start()) return tell(`Stella Live didn't start. What happened is in ${LOG}`);
  }
  if (!session("eval", OPEN).ok) tell(`Stella Live started, but the star didn't come up. What happened is in ${LOG}`);
};

const shortcuts = () => {
  const make = (name: string, args: string) => {
    // wscript runs it with no console window at all.
    const script = path.join(FOLDER, `${name}.vbs`);
    writeFileSync(script, `CreateObject("WScript.Shell").Run """${process.execPath}"" ""${import.meta.path}""${args}", 0, False\r\n`);
    return `$s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) '${name}.lnk')); $s.TargetPath = 'wscript.exe'; $s.Arguments = '"${script}"'; $s.WorkingDirectory = '${path.resolve(import.meta.dir, "../../..")}'; $s.IconLocation = (Join-Path $env:LOCALAPPDATA 'Stella\\Stella.exe') + ',0'; $s.Save()`;
  };
  const made = spawnSync("powershell.exe", ["-NoProfile", "-Command", [make("Stella Live", ""), make("Close Stella Live", " stop")].join("; ")], { encoding: "utf8", windowsHide: true });
  if (made.status) throw new Error(made.stderr);
};

const what = process.argv[2];
if (what === "stop") session("stop", "--keep-data");
else if (what === "shortcuts") shortcuts();
else open();