import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { t } from "../../main/services/i18n-service.js";

/**
 * What happened to one path. `noTrash`: the system has no Trash or Recycle Bin that can take it (a USB stick, an SD
 * card, a network drive, another disk, or too big for the Recycle Bin), so it was left where it is: only an explicit
 * `permanently` deletes it.
 */
export type TrashOutcome = { ok: true } | { ok: false; noTrash: boolean; error: string };

const fail = (error: string, noTrash = false): TrashOutcome => ({ ok: false, noTrash, error });
const messageOf = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? String(error);

let gio: Promise<boolean> | null = null;
const hasGio = () => (gio ??= new Promise((resolve) => execFile("sh", ["-c", "command -v gio"], (error) => resolve(!error))));
const gioTrash = (path: string) =>
  new Promise<boolean>((resolve) => execFile("gio", ["trash", "--", path], { timeout: 60_000 }, (error) => resolve(!error)));

const freeName = (dir: string, name: string): string => {
  if (!existsSync(join(dir, name))) return name;
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 2; ; i++) {
    const next = `${stem} ${i}${ext}`;
    if (!existsSync(join(dir, next)) && !existsSync(join(dir, "..", "info", `${next}.trashinfo`))) return next;
  }
};

const two = (n: number) => String(n).padStart(2, "0");

function linuxHomeTrash(path: string): void {
  const root = join(process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "Trash");
  const files = join(root, "files");
  const info = join(root, "info");
  mkdirSync(files, { recursive: true, mode: 0o700 });
  mkdirSync(info, { recursive: true, mode: 0o700 });
  const name = freeName(files, basename(path));
  const at = new Date();
  const date = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
  const infoFile = join(info, `${name}.trashinfo`);
  writeFileSync(infoFile, `[Trash Info]\nPath=${encodeURI(path).replace(/[?#]/gu, encodeURIComponent)}\nDeletionDate=${date}\n`, { flag: "wx" });
  try {
    renameSync(path, join(files, name));
  } catch (error) {
    rmSync(infoFile, { force: true });
    throw error;
  }
}

async function trashLinux(path: string): Promise<TrashOutcome> {
  // gio puts it in the Trash of whichever disk it is on (or says it can't); it never deletes.
  if ((await hasGio()) && (await gioTrash(path))) return { ok: true };
  try {
    linuxHomeTrash(path);
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EXDEV" ? fail(t("desktop.views.trash.otherDisk", { name: basename(path) }), true) : fail(t("desktop.views.trash.failed", { name: basename(path), error: messageOf(error) }));
  }
}

function trashMac(path: string): TrashOutcome {
  const trash = join(homedir(), ".Trash");
  try {
    renameSync(path, join(trash, freeName(trash, basename(path))));
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EXDEV" ? fail(t("desktop.views.trash.otherDisk", { name: basename(path) }), true) : fail(t("desktop.views.trash.failed", { name: basename(path), error: messageOf(error) }));
  }
}

/**
 * Windows: one PowerShell for the whole batch, never on the host's thread. Windows' own "send to the Recycle Bin"
 * deletes for good, without a word, whatever can't go there (a removable or network drive, a drive whose Recycle Bin
 * is off, anything bigger than its Recycle Bin), so each path is checked first and those are left, reported as
 * `noTrash`. Paths go in, and results come out, through UTF-8 files (never the command line or the console's code page).
 */
const WINDOWS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$job = [IO.File]::ReadAllText($env:STELLA_TRASH_IN, [Text.Encoding]::UTF8) | ConvertFrom-Json
$out = $env:STELLA_TRASH_OUT
$utf8 = New-Object Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class StellaRecycle {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Op { public IntPtr hwnd; public uint func; public string from; public string to; public ushort flags; [MarshalAs(UnmanagedType.Bool)] public bool aborted; public IntPtr maps; public string title; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHFileOperationW(ref Op op);
  // FO_DELETE with FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_NO_CONNECTED_ELEMENTS: no window, ever.
  public static int Recycle(string path) {
    Op op = new Op(); op.func = 3; op.from = path + "\0"; op.flags = (ushort)(0x0040 | 0x0010 | 0x0004 | 0x0400 | 0x2000);
    int r = SHFileOperationW(ref op);
    return r == 0 && op.aborted ? 1223 : r;
  }
}
'@
$bins = @{}
function Get-Bin([string]$path) {
  $root = [IO.Path]::GetPathRoot($path)
  if ($bins.ContainsKey($root)) { return $bins[$root] }
  $bin = @{ ok = $true; max = [int64]-1; why = '' }
  try {
    $policy = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer' -ErrorAction SilentlyContinue
    if ($root.StartsWith('\\')) { $bin = @{ ok = $false; why = 'noBin' } }
    elseif ($policy -and $policy.NoRecycleFiles -eq 1) { $bin = @{ ok = $false; why = 'noBin' } }
    else {
      $drive = New-Object IO.DriveInfo $root
      if ($drive.DriveType -ne [IO.DriveType]::Fixed) { $bin = @{ ok = $false; why = 'noBin' } }
      else {
        $max = [int64]-1
        $letter = $root.Substring(0, 2)
        $volume = Get-CimInstance Win32_Volume -Filter "DriveLetter='$letter'" -ErrorAction SilentlyContinue | Select-Object -First 1
        $guid = if ($volume) { [regex]::Match([string]$volume.DeviceID, '\{[0-9A-Fa-f-]+\}').Value } else { '' }
        $key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\$guid"
        if ($guid -and (Test-Path -LiteralPath $key)) {
          $p = Get-ItemProperty -LiteralPath $key
          if ($p.NukeOnDelete -eq 1) { $bin = @{ ok = $false; why = 'noBin' } }
          elseif ($p.MaxCapacity) { $max = [int64]$p.MaxCapacity * 1MB }
        }
        # Windows hasn't recorded this drive's limit yet: assume the smallest it sets by itself.
        if ($bin.ok) { if ($max -lt 0) { $max = [int64]($drive.TotalSize * 0.05) }; $bin = @{ ok = $true; max = $max; why = '' } }
      }
    }
  } catch { $bin = @{ ok = $false; why = 'noBin' } }
  $bins[$root] = $bin
  return $bin
}
function Get-Size([string]$path, [int64]$limit) {
  $item = Get-Item -LiteralPath $path -Force
  if (-not $item.PSIsContainer) { return [int64]$item.Length }
  $sum = [int64]0
  foreach ($f in (Get-ChildItem -LiteralPath $path -Recurse -Force -File -ErrorAction SilentlyContinue)) { $sum += $f.Length; if ($sum -gt $limit) { break } }
  return $sum
}
function Say($line) { [IO.File]::AppendAllText($out, ($line | ConvertTo-Json -Compress) + [char]10, $utf8) }
for ($i = 0; $i -lt $job.paths.Count; $i++) {
  $p = [string]$job.paths[$i]
  try {
    # .NET removes a link or junction itself, never what it leads to (Remove-Item -Recurse in Windows PowerShell can).
    if ($job.permanently) { if ([IO.Directory]::Exists($p)) { [IO.Directory]::Delete($p, $true) } else { [IO.File]::SetAttributes($p, 'Normal'); [IO.File]::Delete($p) }; Say @{ i = $i; ok = $true }; continue }
    $bin = Get-Bin $p
    if (-not $bin.ok) { Say @{ i = $i; ok = $false; why = $bin.why }; continue }
    if ((Get-Size $p $bin.max) -gt $bin.max) { Say @{ i = $i; ok = $false; why = 'tooBig' }; continue }
    $r = [StellaRecycle]::Recycle($p)
    if ($r -ne 0) { Say @{ i = $i; ok = $false; error = "code $r" }; continue }
    if (Test-Path -LiteralPath $p) { Say @{ i = $i; ok = $false; error = 'still there' }; continue }
    Say @{ i = $i; ok = $true }
  } catch { Say @{ i = $i; ok = $false; error = $_.Exception.Message } }
}
`;

async function trashWindows(paths: string[], permanently: boolean): Promise<TrashOutcome[]> {
  const dir = mkdtempSync(join(tmpdir(), "stella-trash-"));
  const input = join(dir, "in.json");
  const output = join(dir, "out.jsonl");
  writeFileSync(input, JSON.stringify({ paths, permanently }), "utf8");
  writeFileSync(output, "", "utf8");
  // Run from a file: the first PowerShell started with this script inline on its command line held the host's thread
  // for up to 700 ms (measured), one started with -File takes about 15 ms. The BOM makes Windows PowerShell read it as UTF-8.
  const script = join(dir, "trash.ps1");
  writeFileSync(script, `\uFEFF${WINDOWS_SCRIPT}`, "utf8");
  // Big folders take a while to size and move; a stuck PowerShell is stopped, and what it didn't get to says so.
  const limitMs = Math.min(30 * 60_000, 120_000 + paths.length * 5_000);
  try {
    await new Promise<void>((resolve) => {
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
        env: { ...process.env, STELLA_TRASH_IN: input, STELLA_TRASH_OUT: output },
        stdio: "ignore",
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        if (child.pid) execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => undefined);
      }, limitMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      child.once("exit", done);
      child.once("error", done);
    });
    const outcomes: TrashOutcome[] = paths.map((path) => fail(t("desktop.views.trash.recycleBinFailed", { name: basename(path) })));
    for (const line of readFileSync(output, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let row: { i?: number; ok?: boolean; why?: string; error?: string };
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const i = row.i;
      if (typeof i !== "number" || i < 0 || i >= paths.length) continue;
      const name = basename(paths[i]!);
      outcomes[i] = row.ok
        ? { ok: true }
        : row.why === "noBin"
          ? fail(t("desktop.views.trash.noRecycleBin", { name }), true)
          : row.why === "tooBig"
            ? fail(t("desktop.views.trash.tooBigForRecycleBin", { name }), true)
            : permanently
              ? fail(t("desktop.views.trash.deleteFailed", { name, error: row.error ?? "" }))
              : fail(row.error ? t("desktop.views.trash.recycleBinFailedDetail", { name, error: row.error }) : t("desktop.views.trash.recycleBinFailed", { name }));
    }
    return outcomes;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Moves each path to the system's Trash or Recycle Bin, a batch at a time and off the host's thread. What can't go
 * there is left in place and reported `noTrash`; `permanently` deletes instead, and only an App that asked the
 * person first passes it.
 */
export async function trashPaths(paths: readonly string[], options: { permanently?: boolean } = {}): Promise<TrashOutcome[]> {
  if (!paths.length) return [];
  const permanently = options.permanently === true;
  if (process.platform === "win32") return trashWindows([...paths], permanently);
  if (permanently) {
    return Promise.all(
      paths.map(async (path) => {
        try {
          await rm(path, { recursive: true });
          return { ok: true } as const;
        } catch (error) {
          return fail(t("desktop.views.trash.deleteFailed", { name: basename(path), error: messageOf(error) }));
        }
      }),
    );
  }
  if (process.platform === "darwin") return paths.map(trashMac);
  if (process.platform === "linux") {
    const outcomes: TrashOutcome[] = new Array(paths.length);
    let next = 0;
    const worker = async () => {
      while (next < paths.length) {
        const i = next++;
        outcomes[i] = await trashLinux(paths[i]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, paths.length) }, worker));
    return outcomes;
  }
  return paths.map(() => fail(t("desktop.views.trash.none"), true));
}