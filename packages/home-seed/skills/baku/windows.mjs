// Run with Bun. Setup pins the CLI and builds a small .NET launcher in the task's
// temporary folder. No global environment, user PATH or Baku installation edits.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Requires Windows x64");
const [task, ...args] = process.argv.slice(2);
const env = process.env;
const root = join(env.LOCALAPPDATA, "baku");
// The renderer creates a second AF_UNIX socket below scratch/<session>-<pid>/.tmpXXXXXX.
const runtime = join(env.USERPROFILE, ".sba");
const session = args.includes("--session") ? args[args.indexOf("--session") + 1] : "default";
if (Buffer.byteLength(runtime) + Buffer.byteLength(session ?? "default") > 70) {
  throw new Error("Baku socket path too long; use a shorter session name");
}

if (task === "setup") {
  if (env.BAKU_PREFIX || env.BAKU_INSTALL || env.BAKU_RELEASE_URL || env.BAKU_INSTALL_VERSION) {
    throw new Error("Custom Baku installation detected; leave it unchanged");
  }
  const dir = mkdtempSync(join(tmpdir(), "baku-"));
  const setup = spawnSync(join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", String.raw`
    $ErrorActionPreference = 'Stop'
    Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath $env:STELLA_BAKU_SOURCE) -OutputType ConsoleApplication -OutputAssembly (Join-Path $pwd 'stella-baku.exe')
    $receipt = Join-Path $env:LOCALAPPDATA 'baku\install.json'
    $channel = 'stable'
    if (Test-Path -LiteralPath $receipt) {
      $channel = (Get-Content -Raw -LiteralPath $receipt | ConvertFrom-Json).channel
    }
    if ($channel -in 'stable','dev' -and !(Get-Process ba-daemon -ErrorAction SilentlyContinue)) {
      try {
        $url = "https://anoma.ly/release/baku/cli/$channel/install-ps1"
        $installer = Invoke-RestMethod -UseBasicParsing $url
        & ([scriptblock]::Create($installer)) -Channel $channel -NoPath
      } catch {
        if (!(Test-Path -LiteralPath $receipt)) { throw }
        Write-Warning $_
      }
    }`,
  ], {
    cwd: dir, windowsHide: true, stdio: ["ignore", 2, 2],
    env: { ...env, STELLA_BAKU_SOURCE: join(import.meta.dir, "Daemon.cs") },
  });
  if (setup.error) throw setup.error;
  if (setup.status !== 0) throw new Error("Baku setup failed");
  const build = realpathSync(join(root, "current"));
  writeFileSync(join(dir, "build.txt"), build);
  console.error("Baku guide:", join(build, "skills", "baku", "SKILL.md"));
  console.log(dir);
} else {
  const bin = join(readFileSync(join(task, "build.txt"), "utf8"), "bin");
  const daemon = join(task, "stella-baku.exe");
  // If the override is missing, ba silently falls back to a visible renderer.
  if (!existsSync(daemon)) throw new Error("Missing Baku launcher; run setup again");
  const cli = spawnSync(join(bin, "ba.exe"), args, {
    stdio: "inherit", windowsHide: true,
    env: { ...env, BAKU_RUNTIME_DIR: runtime, BAKU_DAEMON_BIN: daemon, STELLA_BA_DAEMON: join(bin, "ba-daemon.exe") },
  });
  if (cli.error) throw cli.error;
  process.exitCode = cli.status ?? 1;
}
