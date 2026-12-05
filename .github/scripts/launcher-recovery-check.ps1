param(
    [Parameter(Mandatory)][ValidateSet('stuck', 'undo', 'reset', 'electron')][string]$Scenario,
    [Parameter(Mandatory)][string]$NewExe,
    [Parameter(Mandatory)][string]$NewVersion,
    [string]$Old = '',
    [Parameter(Mandatory)][string]$Out
)
$ErrorActionPreference = 'Stop'
$ws = $env:GITHUB_WORKSPACE
$work = Join-Path $env:RUNNER_TEMP "recovery-$Scenario"
$root = "$work\root"
$install = "$work\programs"
$channel = "$work\channel"
$published = "$work\published.git"
New-Item -ItemType Directory -Force $root, $install, $channel, $Out | Out-Null
$log = "$root\logs\launcher.log"
$port = 47000 + (Get-Random -Maximum 900)

function Step([string]$text) { Write-Host "::group::$text"; Add-Content "$Out\result.txt" "== $text" }
function EndStep { Write-Host '::endgroup::' }
function Note([string]$text) { Write-Host $text; Add-Content "$Out\result.txt" $text }
function Fail([string]$text) { Note "FAIL: $text"; throw $text }
function Git([string[]]$GitArgs) {
    $saved = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $output = & git.exe @GitArgs 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
    $ErrorActionPreference = $saved
    if ($code -ne 0) { throw "git $($GitArgs -join ' ') failed: $output" }
    return ($output | Out-String).Trim()
}

Git @('-C', $ws, 'fetch', '--quiet', '--no-tags', '--depth', '1', 'origin',
    '+refs/heads/release-only/stella-50:refs/recovery/50',
    '+refs/heads/release-only/stella-55:refs/recovery/55',
    '+refs/heads/release-only/stella-56:refs/recovery/56',
    '+refs/heads/release-only/electron-launchers-0b3e62061:refs/recovery/35',
    '+refs/heads/release-only/stella-57:refs/recovery/57') | Out-Null
$env:GIT_AUTHOR_NAME = 'Stella'; $env:GIT_AUTHOR_EMAIL = 'publish@stella.sh'
$env:GIT_COMMITTER_NAME = 'Stella'; $env:GIT_COMMITTER_EMAIL = 'publish@stella.sh'
$env:GIT_AUTHOR_DATE = '2026-11-30T10:00:00Z'; $env:GIT_COMMITTER_DATE = '2026-11-30T10:00:00Z'
$c50 = Git @('-C', $ws, 'commit-tree', 'refs/recovery/50^{tree}', '-m', 'Stella #50')
$c55 = Git @('-C', $ws, 'commit-tree', 'refs/recovery/55^{tree}', '-p', $c50, '-m', 'Stella #55')
$c56 = Git @('-C', $ws, 'commit-tree', 'refs/recovery/56^{tree}', '-p', $c55, '-m', 'Stella #56')
$c35 = Git @('-C', $ws, 'commit-tree', 'refs/recovery/35^{tree}', '-m', 'Stella #35')
$c57 = Git @('-C', $ws, 'commit-tree', 'refs/recovery/57^{tree}', '-p', $c35, '-m', 'Stella #57')
foreach ($name in 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE') {
    Remove-Item "env:$name"
}
$t56 = Git @('-C', $ws, 'rev-parse', "$c56^{tree}")
Git @('init', '--quiet', '--bare', $published) | Out-Null
function Publish([string]$commit, [string]$name) {
    Git @('-C', $ws, 'push', '--quiet', '--force', $published, "${commit}:refs/heads/main") | Out-Null
    Note "published $name as $commit"
}
Note "history: #50 $c50, #55 $c55, #56 $c56 (tree $t56); #35 $c35, #57 $c57"

Copy-Item $NewExe "$channel\Stella.exe"
Set-Content "$channel\VERSION" $NewVersion -NoNewline
$hash = (Get-FileHash "$channel\Stella.exe" -Algorithm SHA256).Hash.ToLower()
Set-Content "$channel\SHA256SUMS" "$hash  Stella.exe`n" -NoNewline

$server = Start-Process python -PassThru -NoNewWindow -RedirectStandardError "$Out\server.log" -ArgumentList @(
    "`"$ws\.github\scripts\launcher-recovery-server.py`"", $port, "`"$published`"", "`"$channel`"")
Start-Sleep 2

$env:STELLA_LAUNCHER_ROOT = $root
$env:STELLA_LAUNCHER_INSTALL_DIR = $install
$env:STELLA_LAUNCHER_KEY_FILE = "$work\key\signing.pem"
$env:STELLA_LAUNCHER_BACKEND_URL = "http://127.0.0.1:$port"
$env:STELLA_LAUNCHER_STABLE_SECONDS = '20'
Remove-Item env:STELLA_LAUNCHER_UPDATE_URL -ErrorAction SilentlyContinue

function LogLines { if (Test-Path $log) { @(Get-Content $log) } else { @() } }
function AppDir {
    foreach ($dir in @("$root\app") + @(Get-ChildItem "$root\servers" -Directory -ErrorAction SilentlyContinue | ForEach-Object { "$($_.FullName)\app" })) {
        if (Test-Path "$dir\.git") { return $dir }
    }
    Fail "no install under $root"
}
function Head { Git @('-C', (AppDir), 'rev-parse', 'HEAD') }
function Launcher([string]$exe, [string[]]$launcherArgs, [switch]$Wait) {
    $from = (LogLines).Count
    $argList = @($launcherArgs | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } })
    if ($argList.Count -gt 0) {
        $p = Start-Process -FilePath $exe -PassThru -ArgumentList $argList
    } else {
        $p = Start-Process -FilePath $exe -PassThru
    }
    if ($Wait) {
        if (-not $p.WaitForExit(40 * 60 * 1000)) { Fail "$exe $launcherArgs did not finish" }
        Note "exit code $($p.ExitCode)"
    }
    return $from
}
function Since([int]$from) { @(LogLines | Select-Object -Skip $from) }
function Show([int]$from) { Since $from | ForEach-Object { Write-Host $_ } }
function Screenshot([string]$path) {
    try {
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
        $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
        $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
        $graphics.Dispose(); $bitmap.Dispose()
    } catch { Note "screenshot failed: $_" }
}
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class RecoveryWindows {
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
}
"@
function MinimizeInstall {
    Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($work, 'OrdinalIgnoreCase') -and $_.MainWindowHandle -ne 0 } |
        ForEach-Object { [RecoveryWindows]::ShowWindowAsync($_.MainWindowHandle, 6) | Out-Null }
}
function AppLogs {
    $dir = Join-Path $env:USERPROFILE '.stella\logs'
    if (Test-Path $dir) { @(Get-ChildItem $dir -Recurse -Filter 'process-*.txt' | Sort-Object LastWriteTime) } else { @() }
}
function AppSourceEvents {
    AppLogs | ForEach-Object { Get-Content $_.FullName } | Select-String -Pattern 'app-source\.' | ForEach-Object { $_.Line }
}
function WaitFor([int]$from, [string]$pattern, [int]$minutes) {
    $deadline = (Get-Date).AddMinutes($minutes)
    while ((Get-Date) -lt $deadline) {
        if (Since $from | Select-String -Pattern $pattern) { return $true }
        Start-Sleep 3
    }
    return $false
}
function StopInstall {
    Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($work, 'OrdinalIgnoreCase') } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep 3
}

try {
    if ($Scenario -eq 'stuck' -or $Scenario -eq 'undo') {
        Step "install #55 with launcher $Old"
        Invoke-WebRequest "https://dl.stella.sh/launcher/releases/$Old/Stella.exe" -OutFile "$install\Stella.exe"
        Publish $c55 '#55'
        $from = Launcher "$install\Stella.exe" @('--self-test', '--recovery-choice', 'quit', '--capture-dir', "$Out\stuck") -Wait
        Show $from
        if (-not (Since $from | Select-String -SimpleMatch 'recovery: shown')) { Fail "launcher $Old did not show couldn't start on #55" }
        $head = Head
        if ($head -ne $c55) { Fail "install is at $head, not #55" }
        Git @('-C', (AppDir), 'update-ref', 'refs/stella/known-good', $c50) | Out-Null
        Note "stuck on #55 ($head) with launcher $Old; last working version #50"
        EndStep
    }

    if ($Scenario -eq 'stuck') {
        Step 'publish #56 and open Stella again'
        Publish $c56 '#56'
        $env:STELLA_LAUNCHER_UPDATE_URL = "http://127.0.0.1:$port/launcher"
        $env:STELLA_LAUNCHER_UPDATE_SKIP_SIGNATURE = '1'
        $from = Launcher "$install\Stella.exe" @()
        $deadline = (Get-Date).AddMinutes(30)
        $ready = $false
        while ((Get-Date) -lt $deadline) {
            $lines = Since $from
            if ($lines | Select-String -SimpleMatch 'recovery: shown') { Show $from; Fail 'the couldn''t start window showed' }
            $moved = $lines | Select-String -SimpleMatch 'start-failure: moved'
            if ($moved -and ($lines | Select-Object -Skip ($moved[0].LineNumber) | Select-String -SimpleMatch 'supervisor: ready')) { $ready = $true; break }
            Start-Sleep 3
        }
        Start-Sleep 5
        Screenshot "$Out\running-56.png"
        StopInstall
        Show $from
        if (-not $ready) { Fail 'Stella was not ready on a newer version in time' }
        $lines = Since $from
        if (-not ($lines | Select-String -Pattern 'handed over|handing over|exit 0 \(handed over')) { Note 'note: no handover line found' }
        $head = Head
        Note "HEAD $head"
        if ($head -ne $c56) { Fail "HEAD is $head, not #56 $c56" }
        if ($lines | Select-String -SimpleMatch 'Return to the last working version') { Fail 'a return commit was made' }
        Note "PASS: launcher $Old stuck on #55 took launcher $NewVersion on reopen and runs #56 itself, no choice"
        EndStep
    }

    if ($Scenario -eq 'undo') {
        Step "Undo last change with launcher $Old"
        $from = Launcher "$install\Stella.exe" @('--self-test', '--recovery-choice', 'return', '--hold', '5', '--capture-dir', "$Out\undo") -Wait
        Show $from
        $subject = Git @('-C', (AppDir), 'log', '-1', '--format=%s')
        Note "after Undo: HEAD $(Head) '$subject'"
        if ($subject -ne 'Return to the last working version') { Fail "launcher $Old's Undo did not add a return commit" }
        EndStep

        Step 'publish #56; the new launcher starts'
        Publish $c56 '#56'
        Copy-Item -Force $NewExe "$install\Stella.exe"
        $from = Launcher "$install\Stella.exe" @('--self-test', '--hold', '5', '--capture-dir', "$Out\healed") -Wait
        Show $from
        $lines = Since $from
        $tree = Git @('-C', (AppDir), 'rev-parse', 'HEAD^{tree}')
        Note "HEAD $(Head) tree $tree"
        if (-not ($lines | Select-String -SimpleMatch 'heal: brought back')) { Fail 'the return was not brought back' }
        if ($tree -ne $t56) { Fail "files are tree $tree, not #56's $t56" }
        if (-not ($lines | Select-String -SimpleMatch 'supervisor: ready')) { Fail 'Stella was not ready' }
        if ($lines | Select-String -SimpleMatch 'recovery: shown') { Fail 'the couldn''t start window showed' }
        Note "PASS: an install that pressed Undo with launcher $Old runs #56's files again"
        EndStep
    }

    if ($Scenario -eq 'reset') {
        Step 'the new launcher on #55 with nothing newer published'
        Copy-Item -Force $NewExe "$install\Stella.exe"
        Publish $c55 '#55'
        $from = Launcher "$install\Stella.exe" @('--self-test', '--recovery-choice', 'quit', '--capture-dir', "$Out\nothing-newer") -Wait
        Show $from
        $lines = Since $from
        if (-not ($lines | Select-String -SimpleMatch 'start-failure: nothing newer is published')) { Fail 'no check for a newer version' }
        if (-not ($lines | Select-String -SimpleMatch 'recovery: shown')) { Fail 'couldn''t start did not show' }
        Git @('-C', (AppDir), 'update-ref', 'refs/stella/known-good', $c50) | Out-Null
        EndStep

        Step 'Undo last change'
        $from = Launcher "$install\Stella.exe" @('--self-test', '--recovery-choice', 'return', '--hold', '5', '--capture-dir', "$Out\reset") -Wait
        Show $from
        $lines = Since $from
        $head = Head
        $fled = Git @('-C', (AppDir), 'rev-parse', 'refs/stella/returned-from')
        Note "HEAD $head, returned-from $fled"
        if ($head -ne $c50) { Fail "HEAD is $head, not #50 $c50" }
        if ($fled -ne $c55) { Fail "returned-from is $fled, not #55" }
        if (-not ($lines | Select-String -SimpleMatch 'start-failure: the published')) { Note 'note: no second check line (expected after Undo only if it fails again)' }
        if (-not ($lines | Select-String -SimpleMatch 'supervisor: ready')) { Fail 'Stella was not ready on #50' }
        Note 'PASS: Undo went back to #50 itself, no new commit'
        EndStep
    }
    if ($Scenario -eq 'electron') {
        Step "install #35 (Electron) with launcher $Old"
        Invoke-WebRequest "https://dl.stella.sh/launcher/releases/$Old/Stella.exe" -OutFile "$install\Stella.exe"
        Publish $c35 '#35'
        $from = Launcher "$install\Stella.exe" @()
        $stable = WaitFor $from 'stable; refs/stella/known-good' 30
        Screenshot "$Out\on-35.png"
        StopInstall
        Show $from
        if (-not $stable) { Fail "launcher $Old did not get #35 running and stable" }
        if (-not (Since $from | Select-String -SimpleMatch 'spawned Electron')) { Fail '#35 did not run on Electron' }
        if ((Head) -ne $c35) { Fail "install is at $(Head), not #35" }
        EndStep

        Step "publish #57; #35's own update code gets its chance (Stella minimized)"
        Publish $c57 '#57'
        $before = @(AppSourceEvents).Count
        $from = Launcher "$install\Stella.exe" @()
        $deadline = (Get-Date).AddMinutes(20)
        $outcome = 'not applied within 20 minutes'
        while ((Get-Date) -lt $deadline) {
            MinimizeInstall
            $lines = Since $from
            $relaunch = $lines | Select-String -SimpleMatch 'relaunch requested'
            if ($relaunch) {
                $after = $lines | Select-Object -Skip ($relaunch[0].LineNumber)
                if ($after | Select-String -SimpleMatch 'supervisor: ready') { $outcome = 'applied; Stella started again'; break }
                if ($after | Select-String -Pattern 'recovery: shown|launcher: failure') { $outcome = 'applied; the new version did not start'; break }
            }
            Start-Sleep 5
        }
        Start-Sleep 5
        Screenshot "$Out\old-updater.png"
        StopInstall
        Show $from
        $events = @(AppSourceEvents | Select-Object -Skip $before)
        $events | Set-Content "$Out\old-updater-app-source.txt"
        $events | Select-Object -Last 40 | ForEach-Object { Note "  $_" }
        AppLogs | ForEach-Object { Copy-Item $_.FullName "$Out\$($_.Directory.Name)-$($_.Name)" }
        Note "#35's own update code: $outcome; HEAD $(Head)"
        EndStep

        Step "back on #35; the new launcher starts"
        $app = AppDir
        Git @('-C', $app, 'reset', '--hard', '--quiet', $c35) | Out-Null
        Git @('-C', $app, 'clean', '-fdq') | Out-Null
        Git @('-C', $app, 'update-ref', 'refs/stella/known-good', $c35) | Out-Null
        & git.exe -C $app update-ref -d refs/stella/returned-from 2>$null
        Copy-Item -Force $NewExe "$install\Stella.exe"
        $from = Launcher "$install\Stella.exe" @()
        $ready = WaitFor $from 'stella-engine [0-9a-f]+ .*instead of Electron' 30
        if ($ready) { $ready = WaitFor $from 'stable; refs/stella/known-good' 10 }
        Screenshot "$Out\running-57.png"
        StopInstall
        Show $from
        $lines = Since $from
        $head = Head
        Note "HEAD $head"
        if (-not ($lines | Select-String -SimpleMatch 'engine-version: this version pins no engine')) { Fail 'the new launcher did not move #35 to the published version' }
        if ($head -ne $c57) { Fail "HEAD is $head, not #57 $c57" }
        if (-not $ready) { Fail 'Stella was not running and stable on the engine' }
        if ($lines | Select-String -SimpleMatch 'recovery: shown') { Fail 'the couldn''t start window showed' }
        Note "PASS: an install on #35 (Electron) moved to #57 at start with launcher $NewVersion and runs it on the engine, no choice"
        EndStep
    }
} finally {
    StopInstall
    if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
    if (Test-Path $log) { Copy-Item $log "$Out\launcher.log" }
}
