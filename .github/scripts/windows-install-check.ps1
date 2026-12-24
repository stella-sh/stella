# Installs Stella for real on a clean Windows and checks what a person gets around the app: the launcher in its fixed
# place, the Start menu shortcut, stella:// links, notifications, the entry in Installed apps, self-updates and the
# uninstall. For throwaway machines only (GitHub's): it uses the account's own Stella folders and registry.
#   -Exe      the launcher under test, version -Version
#   -Next     the same launcher built as a newer version, what it updates itself to
#   -Old      (instead of a new install) the published launcher an existing install starts from, e.g. 370
#   -During   (instead) uninstalls in the middle of something: "checkout", while Stella still makes the install's
#             checkout, or "update", while it prepares an update from the older release -OldRelease
#   -Missing  (instead) uninstalls nothing: the active release is gone and there is no network
#   -OwnServer (instead) the person chose their own server, which this version of Stella can't use: nothing starts, and
#             nobody is asked anything, until they choose
param(
    [Parameter(Mandatory)][string]$Exe,
    [Parameter(Mandatory)][int]$Version,
    [Parameter(Mandatory)][string]$Next,
    [string]$Old = '',
    [ValidateSet('', 'checkout', 'update')][string]$During = '',
    [switch]$Missing,
    [switch]$OwnServer,
    [string]$OldRelease = '2499636e9c2acfa78fcf16c32f7a941f13f091a5',
    [Parameter(Mandatory)][string]$Out
)
$ErrorActionPreference = 'Stop'
if (-not $env:GITHUB_ACTIONS) { throw 'This installs and uninstalls Stella for this account; it only runs on a throwaway GitHub machine.' }
$root = "$env:LOCALAPPDATA\Stella"
$installed = "$env:LOCALAPPDATA\Programs\Stella\Stella.exe"
$programs = [Environment]::GetFolderPath('Programs')
$lnk = "$programs\Stella.lnk"
$linksKey = 'HKCU:\Software\Classes\stella'
$appsKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Stella'
$downloads = "$env:USERPROFILE\Downloads"
$log = "$root\logs\launcher.log"
$channel = "$env:RUNNER_TEMP\channel"
New-Item -ItemType Directory -Force $Out, $channel, $downloads | Out-Null
if (Test-Path $root) { throw "$root is already here: not a clean machine" }

Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class Win {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr w, uint msg, IntPtr wp, IntPtr lp);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr w, StringBuilder s, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr w, StringBuilder s, int max);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr dialog, int id);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w, out Box box);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint what, uint x, uint y, uint data, UIntPtr extra);
    struct Box { public int Left, Top, Right, Bottom; }
    public static void Click(IntPtr w) {
        Box b; SetProcessDPIAware(); GetWindowRect(w, out b);
        ClickAt((b.Left + b.Right) / 2, (b.Top + b.Bottom) / 2);
    }
    public static void ClickAt(int x, int y) {
        SetCursorPos(x, y); System.Threading.Thread.Sleep(200);
        mouse_event(2, 0, 0, 0, UIntPtr.Zero); System.Threading.Thread.Sleep(60); mouse_event(4, 0, 0, 0, UIntPtr.Zero);
    }
    // A point of the launcher's window, in its own 380 wide layout.
    public static void ClickIn(IntPtr w, int x, int y) {
        Box b; Spot p = new Spot(); SetProcessDPIAware(); GetClientRect(w, out b); ClientToScreen(w, ref p);
        ClickAt(p.X + x * b.Right / 380, p.Y + y * b.Right / 380);
    }
    struct Spot { public int X, Y; }
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr w, out Box box);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr w, ref Spot spot);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out int pid);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr w, int what, out int value, int size);
    // The windows of these programs that a person sees: on the screen, not hidden by Windows, and larger than a tooltip.
    public static string[] Shown(int[] pids) {
        var all = new System.Collections.Generic.List<string>(); IntPtr w = IntPtr.Zero;
        while ((w = FindWindowEx(IntPtr.Zero, w, null, null)) != IntPtr.Zero) {
            int pid, hidden; Box b; GetWindowThreadProcessId(w, out pid); GetWindowRect(w, out b);
            if (Array.IndexOf(pids, pid) < 0 || !IsWindowVisible(w) || b.Right - b.Left < 200 || b.Bottom - b.Top < 200) continue;
            if (DwmGetWindowAttribute(w, 14, out hidden, 4) == 0 && hidden != 0) continue;
            var c = new StringBuilder(64); GetClassName(w, c, 64); all.Add(c + " " + (b.Right - b.Left) + "x" + (b.Bottom - b.Top));
        }
        return all.ToArray();
    }
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr w);
    // Console windows that flash up while Stella installs, runs and is uninstalled; the ones already there don't count.
    public static System.Collections.Generic.List<string> Consoles = new System.Collections.Generic.List<string>();
    public static void WatchConsoles() {
        var seen = new System.Collections.Generic.HashSet<IntPtr>(); bool first = true;
        var t = new System.Threading.Thread(() => {
            while (true) {
                IntPtr w = IntPtr.Zero;
                while ((w = FindWindowEx(IntPtr.Zero, w, null, null)) != IntPtr.Zero) {
                    var c = new StringBuilder(64); GetClassName(w, c, 64); string cls = c.ToString();
                    if (cls != "ConsoleWindowClass" && cls != "CASCADIA_HOSTING_WINDOW_CLASS") continue;
                    if (!IsWindowVisible(w) || !seen.Add(w) || first) continue;
                    var s = new StringBuilder(512); GetWindowText(w, s, 512); lock (Consoles) Consoles.Add(s.ToString());
                }
                first = false; System.Threading.Thread.Sleep(15);
            }
        });
        t.IsBackground = true; t.Start();
    }
    public static string DialogText(IntPtr dialog) {
        var all = new StringBuilder(); IntPtr child = IntPtr.Zero;
        while ((child = FindWindowEx(dialog, child, "Static", null)) != IntPtr.Zero) {
            var s = new StringBuilder(4096); GetWindowText(child, s, 4096); all.Append(s);
        }
        return all.ToString();
    }
}
"@
$failed = @()
function Note([string]$text) { Write-Host $text; Add-Content "$Out\result.txt" $text }
function Check([string]$what, $ok) {
    Note "$(if ($ok) { 'PASS' } else { 'FAIL' })  $what"
    if (-not $ok) { $script:failed += $what }
}
function LogLines { if (Test-Path $log) { @(Get-Content $log) } else { @() } }
function Since([int]$from, [string]$pattern) { @(LogLines | Select-Object -Skip $from | Where-Object { $_ -match $pattern }) }
function WaitUntil([scriptblock]$ready, [int]$seconds) {
    $end = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $end) { if (& $ready) { return $true }; Start-Sleep -Milliseconds 500 }
    return $false
}
function Screenshot([string]$name) {
    try {
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        $image = New-Object System.Drawing.Bitmap $b.Width, $b.Height
        $g = [System.Drawing.Graphics]::FromImage($image)
        $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
        $image.Save("$Out\$name.png"); $g.Dispose(); $image.Dispose()
    } catch { Note "no screenshot ${name}: $_" }
}
function Offer([string]$file, [int]$number) {
    if (-not $file) { Remove-Item "$channel\*" -Force; return }
    Copy-Item $file "$channel\Stella.exe" -Force
    Set-Content "$channel\SHA256SUMS" "$((Get-FileHash $file -Algorithm SHA256).Hash.ToLower())  Stella.exe`n" -NoNewline
    Set-Content "$channel\VERSION" "$number" -NoNewline
}
# NullString: PowerShell hands $null to a string parameter as "", a window without a title.
function LauncherWindow { [Win]::FindWindow('StellaLauncherWindow', [NullString]::Value) }
function Launchers { @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -like "$downloads\*" -or $_.ExecutablePath -like "$(Split-Path $installed)\*") }) }
# Starts something and waits until Stella is up and the launcher has put its things in place.
function Open-Stella([string]$what, [switch]$Old) {
    $from = (LogLines).Count
    if ($what -like '*.exe') { Start-Process $what } else { Invoke-Item $what }
    if (-not (WaitUntil { Since $from 'supervisor: ready' } 1200)) { Screenshot 'not-ready'; throw "Stella didn't get ready from $what" }
    if (-not $Old) { Start-Sleep 20 }
    return $from
}
function Its-Programs { @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$root\*" }) }
# Quit in Stella itself, and Stella opened again a few seconds later.
function Quit-Reopen([string]$what) {
    $from = (LogLines).Count
    try { $null = Invoke-WebRequest -Method Post "http://127.0.0.1:$($env:STELLA_RUNE_CTL_PORT)/quit" -TimeoutSec 8 } catch { }
    $began = Get-Date
    Check 'a quit in Stella ends it' ((WaitUntil { (Launchers).Count -eq 0 } 60) -and (Since $from 'stella-engine is exiting with 0'))
    Note "      quitting took $([int]((Get-Date) - $began).TotalSeconds) s"
    Start-Sleep 3
    $null = Open-Stella $what
    $shown = [Win]::Shown(@(@(Launchers; Its-Programs) | ForEach-Object ProcessId))
    Check "opened again, Stella runs once, with one window ($($shown -join ', '))" ((Launchers).Count -eq 1 -and $shown.Count -eq 1)
    Screenshot 'opened-again'
}
# Every outgoing connection the installed launcher and what it started have made since then, from Windows' own record,
# but for the launcher's look for an update, which is answered here.
function Asked([datetime]$since) {
    Start-Sleep 3
    $its = @{}
    foreach ($e in Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4688, 5156; StartTime = $since } -ErrorAction SilentlyContinue | Sort-Object RecordId) {
        $p = $e.Properties
        if ($e.Id -eq 4688) {
            $started = [long]$p[4].Value
            if ($p[5].Value -eq $installed -or $its[[long]$p[7].Value]) { $its[$started] = Split-Path -Leaf $p[5].Value } else { $its.Remove($started) }
        } elseif ($its[[long]$p[0].Value] -and $p[2].Value -eq '%%14593' -and "$($p[5].Value):$($p[6].Value)" -ne '127.0.0.1:47113') {
            "$($its[[long]$p[0].Value]) to $($p[5].Value):$($p[6].Value)"
        }
    }
}
# Opens a stella:// link. With nothing there to open it, Windows asks for an app and never comes back, so that ends the check.
function Open-Link([string]$link) {
    $opens = (Get-ItemProperty "$linksKey\shell\open\command" -ErrorAction SilentlyContinue).'(default)'
    if ($opens -notmatch '^"([^"]+)"' -or -not (Test-Path $Matches[1])) { throw 'nothing opens stella:// links' }
    Start-Process $link
}
# As the end of a Windows session: the launcher asks Stella to quit and goes.
function Close-Stella {
    $from = (LogLines).Count
    $w = LauncherWindow
    if ($w -eq [IntPtr]::Zero) { throw 'the launcher that runs has no window to ask' }
    $null = [Win]::PostMessage($w, 0x16, [IntPtr]1, [IntPtr]::Zero)
    $began = Get-Date
    if (-not (WaitUntil { (Launchers).Count -eq 0 } 90)) { throw "Stella didn't quit" }
    # Noted only: a slow quit isn't what this checks.
    Note "      quitting took $([int]((Get-Date) - $began).TotalSeconds) s"
    return $from
}
function Shortcut {
    if (-not (Test-Path $lnk)) { return $null }
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
    $item = (New-Object -ComObject Shell.Application).NameSpace($programs).ParseName('Stella.lnk')
    [pscustomobject]@{ Target = $s.TargetPath; Icon = $s.IconLocation; Id = $item.ExtendedProperty('System.AppUserModel.ID') }
}
function FileVersion([string]$path) { if (Test-Path $path) { [Diagnostics.FileVersionInfo]::GetVersionInfo($path).FileBuildPart } else { 0 } }
# What Windows says about notifications from Stella's app id; asked in Windows PowerShell, which has the WinRT types.
function Notifications {
    $ask = '[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]|Out-Null;' +
        '$x=New-Object Windows.Data.Xml.Dom.XmlDocument;$x.LoadXml("<toast><visual><binding template=''ToastGeneric''><text>Stella</text></binding></visual></toast>");' +
        'try{$n=[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("com.stella.app");$n.Show([Windows.UI.Notifications.ToastNotification]::new($x));Start-Sleep 3;' +
        '"shown=" + [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory("com.stella.app").Count + " setting=" + $n.Setting}catch{"refused: " + $_.Exception.InnerException.Message}'
    $ask = '[Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom,ContentType=WindowsRuntime]|Out-Null;' + $ask
    return ((powershell.exe -NoProfile -Command $ask) -join ' ').Trim()
}
function Check-Place([string]$when, [int]$expected, [bool]$menu = $true) {
    $s = Shortcut
    Check "$when`: Stella.exe is in Programs\Stella, version $expected" ((FileVersion $installed) -eq $expected)
    if ($menu) {
        Check "$when`: one Start menu entry, to that file, with Stella's icon and app id" ($s -and $s.Target -eq $installed -and $s.Icon -like "$installed*" -and $s.Id -eq 'com.stella.app' -and @(Get-StartApps | Where-Object { $_.AppID -eq 'com.stella.app' }).Count -eq 1)
    } else { Check "$when`: the shortcut the person deleted stays gone" (-not $s) }
    Check "$when`: stella:// links open that file" ((Get-ItemProperty "$linksKey\shell\open\command" -ErrorAction SilentlyContinue).'(default)' -eq "`"$installed`" `"%1`"")
    $entry = Get-ItemProperty $appsKey -ErrorAction SilentlyContinue
    Check "$when`: Installed apps lists Stella 1.0.$expected, $([int]($entry.EstimatedSize / 1024)) MB" ($entry.DisplayName -eq 'Stella' -and $entry.DisplayVersion -eq "1.0.$expected" -and $entry.EstimatedSize -gt 100000 -and $entry.UninstallString -eq "`"$installed`" --uninstall")
}
# Brings a covered window back as a person does, with the mouse on Stella's buttons in the taskbar and, when a button
# stands for several windows, on the small pictures it then shows. Says which way worked.
function From-Taskbar([IntPtr]$window) {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
    $null = [Win]::SetProcessDPIAware()
    $front = { [Win]::GetForegroundWindow() -eq $window }
    $every = [Windows.Automation.Condition]::TrueCondition
    function Seen([bool]$taskbar) {
        foreach ($top in [Windows.Automation.AutomationElement]::RootElement.FindAll('Children', $every)) {
            $class = $top.Current.ClassName
            if ($(if ($taskbar) { $class -ne 'Shell_TrayWnd' } else { $class -notmatch 'XamlExplorerHostIslandWindow|TaskListThumbnailWnd' })) { continue }
            foreach ($e in $top.FindAll('Descendants', $every)) {
                $r = $e.Current.BoundingRectangle
                if ($e.Current.Name -like 'Stella*' -and -not $r.IsEmpty -and $r.Width -gt 8 -and $(if ($taskbar) { $e.Current.ClassName -match 'TaskListButton' } else { $true })) {
                    [pscustomobject]@{ Name = $e.Current.Name; Class = $e.Current.ClassName; Id = $e.Current.AutomationId; X = [int]($r.X + $r.Width / 2); Y = [int]($r.Y + $r.Height / 2) }
                }
            }
        }
    }
    $buttons = @(Seen $true)
    $buttons | ForEach-Object { Note "      in the taskbar: '$($_.Name)' ($($_.Id))" }
    for ($b = 0; $b -lt $buttons.Count; $b++) {
        for ($i = 0; $i -lt 6; $i++) {
            [Win]::ClickAt($buttons[$b].X, $buttons[$b].Y); Start-Sleep 2
            Screenshot "taskbar-$b-$i"
            if (& $front) { return "a click on '$($buttons[$b].Name)'" }
            $choice = @(Seen $false | Sort-Object X, Y -Unique)
            # The pictures of two windows aren't always readable by name: they stand side by side above the button.
            if (-not $choice -and $buttons[$b].Name -match ' 2 running windows') {
                $choice = @(-85, 108 | ForEach-Object { [pscustomobject]@{ Name = $(if ($_ -lt 0) { 'the left picture' } else { 'the right picture' }); Class = 'by position'; X = $buttons[$b].X + $_; Y = $buttons[$b].Y - 99 } })
            }
            if ($i -eq 0) { $choice | ForEach-Object { Note "      it then shows: '$($_.Name)' ($($_.Class)) at $($_.X), $($_.Y)" } }
            if ($i -ge $choice.Count) { break }
            [Win]::ClickAt($choice[$i].X, $choice[$i].Y); Start-Sleep 2
            Screenshot "taskbar-$b-$i-chosen"
            if (& $front) { return "a click on '$($buttons[$b].Name)', then on '$($choice[$i].Name)', number $($i + 1) of $($choice.Count)" }
        }
    }
    return ''
}
# Answers the launcher's question (6 yes, 7 no, 2 the only button, OK) and returns what it said.
function Answer([int]$button, [string]$name, [int]$seconds = 60, [switch]$Covered) {
    $script:dialog = [IntPtr]::Zero
    if (-not (WaitUntil { ($script:dialog = [Win]::FindWindow('#32770', 'Stella')) -ne [IntPtr]::Zero } $seconds)) { Screenshot "$name-missing"; throw "no question from the uninstall ($name)" }
    Start-Sleep 1
    $text = [Win]::DialogText($script:dialog)
    Note "      it says: $($text -replace '\s+', ' ')"
    Screenshot $name
    # With the mouse, as a person does: Windows lets a program come to the front only after real input.
    if ($Covered -and [Win]::GetForegroundWindow() -ne $script:dialog) {
        $way = From-Taskbar $script:dialog
        Check "the covered message comes back through the taskbar: $way" $way
        Screenshot "$name-back"
    }
    [Win]::Click([Win]::GetDlgItem($script:dialog, $button))
    if (-not (WaitUntil { [Win]::FindWindow('#32770', 'Stella') -ne $script:dialog } 10)) { Screenshot "$name-stays"; throw "the message stays open ($name)" }
    if ($Covered) { Start-Sleep 1; Screenshot "$name-closed"; Check 'a click on OK closes it' $true }
    return $text
}

$server = Start-Process python -PassThru -WindowStyle Hidden -ArgumentList @('-m', 'http.server', '47113', '--bind', '127.0.0.1', '--directory', "`"$channel`"")
$env:STELLA_LAUNCHER_UPDATE_URL = 'http://127.0.0.1:47113'
$env:STELLA_LAUNCHER_UPDATE_SKIP_SIGNATURE = '1'
$env:STELLA_COUNTS_INTERNAL = '1'
$download = "$downloads\Stella (1).exe"
$app = "$root\app"
$data = "$env:USERPROFILE\.stella"
function Git-Exe { if (Get-Command git -ErrorAction SilentlyContinue) { 'git' } else { throw 'this check needs git' } }
function Start-Uninstall {
    $null = (Get-ItemProperty $appsKey).UninstallString -match '^"([^"]+)" (.+)$'
    Start-Process $Matches[1] $Matches[2] -PassThru
}
[Win]::WatchConsoles()
$nextVersion = $Version + 1
function Missing-Release {
    Note '== The active release is missing without an uninstall, and there is no network'
    $slots = Get-Content "$root\slots.json" -Raw | ConvertFrom-Json
    $good = $slots.active
    $slots | Add-Member -Force knownGood $good; $slots | Add-Member -Force knownGoodPath "releases/$good"
    $slots.active = 'a' * 40; $slots.activePath = "releases/$('a' * 40)"
    Set-Content "$root\slots.json" ($slots | ConvertTo-Json -Depth 20)
    # Only for what this check starts: every address of ours answers nothing.
    $env:HTTPS_PROXY = $env:HTTP_PROXY = 'http://127.0.0.1:9'
    $from = Open-Stella $installed
    Check 'the network was off for the launcher' (Since $from 'port 9\b|127\.0\.0\.1:9\b')
    $now = Get-Content "$root\slots.json" -Raw | ConvertFrom-Json
    Check "Stella starts its last good version ($($now.active))" ($now.active -eq $good -and -not (Since $from 'Stella was uninstalled here'))
    $null = Close-Stella
}
function Own-Server {
    Note "== The person chose their own server, which this version of Stella can't use"
    # What connecting to one leaves (self-host-service.ts): the server's folder and server.json. Nothing answers there.
    New-Item -ItemType Directory -Force "$env:APPDATA\Stella\servers\made-up-server" | Out-Null
    Set-Content "$root\server.json" (@{ origin = 'http://127.0.0.1:47114'; serverId = 'made-up-server'; name = 'Made-up server' } | ConvertTo-Json)
    $file = (Get-FileHash "$root\server.json").Hash
    wevtutil sl Security /ms:268435456
    foreach ($what in '{0CCE922B-69AE-11D9-BED3-505054503030}', '{0CCE9226-69AE-11D9-BED3-505054503030}') { auditpol /set "/subcategory:$what" /success:enable | Out-Null } # program starts, connections
    function Start-Stopped([string]$picture) {
        $script:from = (LogLines).Count
        $script:began = Get-Date
        Start-Process $installed
        $null = WaitUntil { Since $from 'nothing is started|supervisor: spawned' } 120
        Start-Sleep 10
        Screenshot $picture
        $shown = [Win]::Shown(@(@(Launchers; Its-Programs) | ForEach-Object ProcessId))
        $stopped = (Since $from 'nothing is started') -and -not (Since $from 'supervisor: spawned') -and (Its-Programs).Count -eq 0
        Check "the launcher says that Stella didn't start, and starts nothing ($($shown -join ', '))" ($stopped -and $shown.Count -eq 1 -and $shown[0] -like 'StellaLauncherWindow*')
        $asked = @(Asked $began | Sort-Object -Unique)
        Check "nobody is asked anything before the person chooses ($($asked -join ', '))" ($asked.Count -eq 0)
        if (-not $stopped) { throw 'Stella started without the server the person chose' }
    }
    Start-Stopped 'own-server'
    [Win]::ClickIn((LauncherWindow), 109, 334)
    Check 'Close ends everything' ((WaitUntil { (Launchers).Count -eq 0 } 20) -and (Since $from 'launcher: exit 0') -and (Its-Programs).Count -eq 0 -and -not (Test-Path "$root\server-default-chosen.json"))

    Start-Stopped 'own-server-again'
    [Win]::ClickIn((LauncherWindow), 271, 334)
    Check "Use Stella's cloud starts Stella" ((WaitUntil { Since $from 'supervisor: ready' } 300) -and (Since $from "the person chose Stella's cloud"))
    Start-Sleep 10
    Screenshot 'own-server-cloud'
    Check 'Windows recorded the connections Stella makes then, so there were none before' (@(Asked $began).Count -gt 0)
    $null = Close-Stella
    $from = Open-Stella $installed
    Check 'the choice is remembered, and server.json stays as it was' (-not (Since $from 'nothing is started') -and (Get-FileHash "$root\server.json").Hash -eq $file)
    $null = Close-Stella
}
function Run-Check {
    # A console window as a program without one gets it, so that seeing none below means there was none.
    Start-Sleep 1
    Start-Process "$env:SystemRoot\System32\PING.EXE" '-n 2 127.0.0.1' -Wait
    Check "a console window would be noticed ($([Win]::Consoles -join ', '))" ([Win]::Consoles.Count -gt 0)
    [Win]::Consoles.Clear()

    if ($Old) {
        Note "== An install made with the published launcher $Old"
        Invoke-WebRequest "https://dl.stella.sh/launcher/releases/$Old/Stella.exe" -OutFile $download
        $null = Open-Stella $download
        Note "      before: shortcut $(Test-Path $lnk), links $(Test-Path $linksKey), entry $(Test-Path $appsKey), notifications: $(Notifications)"
        Check "launcher $Old leaves no Start menu entry (the fault)" (-not (Test-Path $lnk))
        $null = Close-Stella
        Note '== It updates itself to this launcher'
        Offer $Exe $Version
        $from = Open-Stella $download
        Check 'the new launcher took over by its trial' (Since $from "update: $Version is now the installed launcher")
        Check-Place 'after the update' $Version
        Note "      after: notifications: $(Notifications)"
        $null = Close-Stella
        Remove-Item $download
        $null = Open-Stella $lnk
        Check 'Stella starts from the Start menu without the download' ((Launchers)[0].ExecutablePath -eq $installed)
        Check-Place 'at the next start' $Version
        Screenshot 'repaired'
        $null = Close-Stella
        return
    }

    Copy-Item $Exe $download
    if ($Missing) {
        $null = Open-Stella $download
        Check 'the install has its checkout' (WaitUntil { (Test-Path "$app\.git\HEAD") -and -not (Get-Process git -ErrorAction SilentlyContinue) } 900)
        $null = Close-Stella
        Missing-Release
        return
    }
    if ($OwnServer) {
        $null = Open-Stella $download
        $null = Close-Stella
        Own-Server
        return
    }
    if ($During) {
        if ($During -eq 'checkout') {
            Note '== Uninstalled while Stella is still making the checkout'
            Start-Process $download
            if (-not (WaitUntil { Since 0 'listed in Installed apps' } 1200)) { throw 'no entry in Installed apps' }
            Check 'the checkout is being made' (WaitUntil { Test-Path "$app\.git" } 600)
        } else {
            Note "== Uninstalled while Stella prepares an update from $OldRelease"
            $env:STELLA_LAUNCHER_BUNDLE_MANIFEST = "https://dl.stella.sh/app-bundles/stella-app-prod/$OldRelease/app-bundle.json"
            $null = Open-Stella $download
            $null = Close-Stella
            Remove-Item env:STELLA_LAUNCHER_BUNDLE_MANIFEST
            Start-Process $installed
            Check 'the update is being prepared' (WaitUntil { Get-ChildItem "$root\releases" -Force | Where-Object { $_.Name -notlike "$OldRelease*" } } 1200)
        }
        $doing = { "$(@(Get-Process git -ErrorAction SilentlyContinue).Count) git running; releases holds $((Get-ChildItem "$root\releases" -Force).Name -join ', ')" }
        Note "      as the uninstall is started: $(& $doing)"
        $p = Start-Uninstall
        $null = WaitUntil { [Win]::FindWindow('#32770', 'Stella') -ne [IntPtr]::Zero } 60
        Note "      as it asks: $(& $doing)"
        $null = Answer 6 'busy-uninstall'
        # The last message stays open while Stella is installed again, and is closed only then.
        if (-not (WaitUntil { Since 0 'uninstall: done' } 400)) { Screenshot 'not-removed'; throw 'the uninstall did not finish' }
        Start-Sleep 3
        $message = [Win]::FindWindow('#32770', 'Stella')
        Check 'its last message is in front' ($message -ne [IntPtr]::Zero -and [Win]::GetForegroundWindow() -eq $message)
        Screenshot 'last-message'
        # The launcher gives an engine that has announced its exit 10 s more, as at every quit.
        Check 'Stella was asked to quit' (Since 0 'asks Stella to quit')
        Note "      $((Since 0 'stella-engine exited|teardown is still running') -replace '^\S+ ' -join '; ')"
        Check 'no lock is left in the checkout' (-not (Get-ChildItem "$app\.git" -Recurse -Force -Filter '*.lock' -ErrorAction SilentlyContinue))
        if (Test-Path "$app\.git\HEAD") {
            $fsck = (& (Git-Exe) -c safe.directory=* -C $app fsck --connectivity-only 2>&1 | Out-String).Trim()
            Check "its git is whole ($($fsck -replace '\s+', ' '))" ($fsck -notmatch 'error|fatal|missing|broken')
        }
        $from = Open-Stella $download
        Check 'Stella installs and starts again with that message still open' (-not $p.HasExited)
        $linked = (LogLines).Count
        Open-Link 'stella://app?id=disk-space-analyzer'
        Check 'a link reaches that Stella' (WaitUntil { Since $linked 'a stella:// link goes to Stella' } 30)
        $null = Answer 2 'busy-uninstalled' -Covered # by the window of the Stella that just started
        Check 'the uninstall ends with it' ($p.WaitForExit(20000) -and $p.ExitCode -eq 0)
        Start-Sleep 10
        Check 'closing it touches nothing: Stella still runs' ((Launchers).Count -ge 1 -and (Get-Process stella-engine -ErrorAction SilentlyContinue) -and -not (Since $from 'uninstall:|asks Stella to quit'))
        Check-Place 'after installing again' $Version
        Check 'no version had to be given up' (-not (Since $from 'recovery: rung'))
        Check 'the note of the uninstall is gone' (-not (Test-Path "$root\launcher-uninstalled.json"))
        $null = WaitUntil { (Test-Path "$app\.git\HEAD") -and -not (Get-Process git -ErrorAction SilentlyContinue) } 600
        Check 'the checkout is made in the end' (Test-Path "$app\.git\HEAD")
        $null = Close-Stella
        return
    }

    Note '== A new person: downloads Stella and opens it'
    Note "      before: notifications: $(Notifications)"
    $null = Open-Stella $download
    Check-Place 'after the first start' $Version
    $toast = Notifications
    Note "      after: notifications: $toast"
    Check 'Windows shows notifications from Stella' ($toast -match 'shown=[1-9]')
    Screenshot 'first-start'

    Note '== A link opens the Stella that runs'
    $from = (LogLines).Count
    Open-Link 'stella://app?id=disk-space-analyzer'
    Check 'the launcher hands the link to Stella' (WaitUntil { Since $from 'a stella:// link goes to Stella' } 30)
    Check 'Stella opens what the link names' (WaitUntil { Get-ChildItem "$env:USERPROFILE\.stella" -Recurse -File -Filter '*.json' -ErrorAction SilentlyContinue | Where-Object { $_.Length -lt 100KB } | Select-String -Pattern 'disk-space-analyzer' -List } 30)
    Start-Sleep 5; Screenshot 'link'
    $null = Close-Stella

    Note '== A link with a quote mark in it, made to add options'
    $evil = "$env:RUNNER_TEMP\evil.exe"
    Copy-Item "$env:SystemRoot\System32\timeout.exe" $evil
    $from = (LogLines).Count
    Start-Process $download
    if (-not (WaitUntil { Since $from 'supervisor: ready' } 300)) { throw "Stella didn't get ready" }
    foreach ($link in 'stella://app" --uninstall', 'STELLA:" --uninstall') {
        $from = (LogLines).Count
        Open-Link $link
        Check "while Stella runs, nothing after the link counts: $link" (WaitUntil { Since $from 'ignoring what came after a stella: link' } 30)
        Start-Sleep 3
        Check 'no uninstall is asked' ([Win]::FindWindow('#32770', 'Stella') -eq [IntPtr]::Zero -and -not (Since $from 'uninstall:'))
    }
    $null = Close-Stella
    $from = (LogLines).Count
    Open-Link "stella://app?id=disk-space-analyzer`" --engine-bin `"$evil"
    Check 'the same when Stella is closed: it starts as always' ((WaitUntil { Since $from 'supervisor: ready' } 300) -and (Since $from 'ignoring what came after a stella: link'))
    Check 'the log keeps nothing of it' (-not (Select-String -Path $log -Pattern 'evil|--engine-bin|ignoring argument' -Quiet))
    $null = Close-Stella

    Note '== The download is deleted'
    Remove-Item $download
    $before = @((Get-Item $lnk).LastWriteTimeUtc, (Get-Item $installed).LastWriteTimeUtc)
    $from = Open-Stella $lnk
    Check 'Stella starts from the Start menu without the download' ((Launchers)[0].ExecutablePath -eq $installed)
    Check 'a second start changes nothing' (-not (Since $from 'install: (put|wrote|stella://|listed)') -and $before[0] -eq (Get-Item $lnk).LastWriteTimeUtc -and $before[1] -eq (Get-Item $installed).LastWriteTimeUtc)
    $null = Close-Stella
    $from = (LogLines).Count
    Open-Link 'stella://app?id=disk-space-analyzer'
    Check 'a link starts Stella when it is closed' (WaitUntil { (Since $from 'supervisor: ready') } 300)
    $null = Close-Stella

    Note '== Stella is quit and opened again'
    $env:STELLA_RUNE_CTL_PORT = '17811' # what Stella takes the quit on
    $null = Open-Stella $lnk
    Quit-Reopen $lnk
    $null = Close-Stella
    Remove-Item env:STELLA_RUNE_CTL_PORT

    Note '== The person deletes the shortcut, then Stella updates itself'
    Remove-Item $lnk
    $null = Open-Stella $installed
    Check 'a deleted shortcut stays gone' (-not (Test-Path $lnk))
    $null = Close-Stella
    Offer $Next $nextVersion
    $from = Open-Stella $installed
    Check 'the update took over by its trial' (Since $from "update: $nextVersion is now the installed launcher")
    Check-Place 'after the self-update' $nextVersion $false
    $null = Close-Stella

    Note '== An older download opened again'
    Offer '' 0
    Copy-Item $Exe $download
    $from = Open-Stella $download
    Check 'it leaves the newer launcher in place' ((FileVersion $installed) -eq $nextVersion -and (Since $from "is $nextVersion, newer than this"))
    $null = Close-Stella
    Remove-Item $download

    Note "== The person's own things, then the uninstall"
    $null = Open-Stella $installed
    # Their own change: a commit in the install's checkout, which then runs (slots.json as the app writes it).
    $git = Git-Exe
    $env:GIT_CONFIG_COUNT = '1'; $env:GIT_CONFIG_KEY_0 = 'safe.directory'; $env:GIT_CONFIG_VALUE_0 = '*'
    $made = WaitUntil { (Test-Path "$app\.git\HEAD") -and -not (Get-Process git -ErrorAction SilentlyContinue) -and (& $git -C $app rev-parse -q --verify HEAD 2>$null) } 900
    Start-Sleep 30
    $null = Close-Stella
    Check 'the install has its checkout' $made
    Set-Content "$app\packages\desktop-rune\my-change.txt" 'mine'
    & $git -C $app add packages/desktop-rune/my-change.txt
    & $git -C $app -c user.name=Person -c user.email=person@test.stella.local commit -q -m 'My change'
    $mine = (& $git -C $app rev-parse HEAD).Trim()
    $slots = Get-Content "$root\slots.json" -Raw | ConvertFrom-Json
    $slots.baseRelease = $slots.active; $slots.baseReleasePath = $slots.activePath
    $slots.mode = 'custom'; $slots.active = $mine; $slots.activePath = 'app'; $slots.knownGood = $mine; $slots.knownGoodPath = 'app'
    $slots.PSObject.Properties.Remove('live')
    Set-Content "$root\slots.json" ($slots | ConvertTo-Json -Depth 20)
    New-Item -ItemType Directory -Force "$root\servers\own" | Out-Null; Set-Content "$root\servers\own\kept.txt" 'mine'
    Set-Content "$data\my-file.txt" 'mine'
    # Another program can hold the browsers' entry: one that names its helper isn't ours.
    $other = "$env:RUNNER_TEMP\other-host.json"
    Set-Content $other (@{ name = 'com.stella.browser_bridge'; path = "$env:LOCALAPPDATA\Other\helper.exe" } | ConvertTo-Json)
    $from = Open-Stella $installed
    # What really runs since a start: the last engine was started for their commit, in app, got ready, and nothing was given up.
    function Runs-Mine([int]$from) {
        $s = Get-Content "$root\slots.json" -Raw | ConvertFrom-Json
        $spawned = @(Since $from 'supervisor: spawned')[-1]
        Note "      $($spawned -replace '^\S+ ')"
        $s.active -eq $mine -and $s.activePath -eq 'app' -and $spawned -match "for $($mine.Substring(0, 12)) \(app\)" -and -not (Since $from 'recovery: rung')
    }
    Check "Stella runs the person's own version" (Runs-Mine $from)
    $dead = @(Get-ChildItem $app -Recurse -Force -Directory -Attributes ReparsePoint -ErrorAction SilentlyContinue | Where-Object { "$($_.Target)" -match '\\Stella\\(releases|runtimes|bin|run)\\' })
    Check "nothing in the checkout links into what an uninstall removes ($($dead.Count))" ($dead.Count -eq 0)
    $chrome = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.stella.browser_bridge'
    $edge = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.stella.browser_bridge'
    # As register-stella-native-messaging-host.ts writes it once the browser extension is used.
    $ours = "$env:RUNNER_TEMP\stella-host.json"
    Set-Content $ours (@{ name = 'com.stella.browser_bridge'; path = "$app\packages\stella-browser\bin\stella-browser-win32-x64.exe" } | ConvertTo-Json)
    $null = New-Item -Force $chrome; Set-ItemProperty $chrome '(default)' $ours
    $null = New-Item -Force $edge; Set-ItemProperty $edge '(default)' $other
    $kept = @(Get-ChildItem $data -Recurse -File -Force | Where-Object { $_.FullName -notmatch '\\(logs|run|cache|tmp)\\' }).Count

    $p = Start-Uninstall
    $asked = Answer 7 'uninstall-asks'
    $p.WaitForExit(20000) | Out-Null
    Check 'it asks first, says what stays and that Stella will close' ($asked -match 'chats, files and changes stay' -and $asked -match 'will close')
    Check 'No leaves everything, with Stella open' ((Test-Path $installed) -and (Launchers).Count -ge 1 -and (Test-Path $appsKey))

    $null = Close-Stella
    $p = Start-Uninstall
    $null = WaitUntil { [Win]::FindWindow('#32770', 'Stella') -ne [IntPtr]::Zero } 60
    Copy-Item $Next $download
    $null = Open-Stella $download
    Check 'a downloaded Stella starts while the question is still open' (-not $p.HasExited)
    $from = (LogLines).Count
    Open-Link 'stella://app?id=disk-space-analyzer'
    Check 'a link reaches it, and the question stays' ((WaitUntil { Since $from 'a stella:// link goes to Stella' } 30) -and -not $p.HasExited)
    $null = Answer 7 'question-left-open'

    $from = (LogLines).Count
    $p = Start-Uninstall
    $null = Answer 6 'uninstall-yes'
    $said = Answer 2 'uninstall-done' 600
    Check 'the uninstall ends by itself' ($p.WaitForExit(20000) -and $p.ExitCode -eq 0)
    Check 'Stella was asked to quit and did, not ended' ((Since $from 'asks Stella to quit') -and (Since $from 'stella-engine is exiting with 0') -and -not (Since $from 'did not quit in time'))
    Check 'it says what stays and where' ($said -match 'delete those folders' -and $said.Contains($root) -and $said.Contains($data) -and $said.Contains("$env:APPDATA\Stella") -and (Test-Path "$env:APPDATA\Stella"))
    Check 'the program is gone' (-not (Test-Path (Split-Path $installed)) -and -not (Test-Path "$root\releases") -and -not (Test-Path "$root\runtimes") -and -not (Test-Path "$root\bin"))
    Check 'the shortcut, links and entry are gone' (-not (Test-Path $lnk) -and -not (Test-Path $linksKey) -and -not (Test-Path $appsKey))
    Check "Chrome's entry is gone; the one that names another program stays" (-not (Test-Path $chrome) -and (Get-ItemProperty $edge).'(default)' -eq $other)
    Check 'chats, files and changes are all still there' ((Test-Path "$data\my-file.txt") -and (Test-Path "$root\servers\own\kept.txt") -and (& git -C $app rev-parse HEAD).Trim() -eq $mine -and @(Get-ChildItem $data -Recurse -File -Force | Where-Object { $_.FullName -notmatch '\\(logs|run|cache|tmp)\\' }).Count -ge $kept)

    Note '== A test copy or second install takes nothing over'
    $env:STELLA_LAUNCHER_ROOT = "$env:RUNNER_TEMP\test-root"
    Start-Process $Exe
    Check 'the test copy gets ready' (WaitUntil { (Test-Path "$env:RUNNER_TEMP\test-root\logs\launcher.log") -and (Select-String 'supervisor: ready' "$env:RUNNER_TEMP\test-root\logs\launcher.log") } 1200)
    Start-Sleep 15
    Check 'no shortcut, links, entry or installed copy from it' (-not (Test-Path $lnk) -and -not (Test-Path $linksKey) -and -not (Test-Path $appsKey) -and -not (Test-Path $installed))
    $null = [Win]::PostMessage((LauncherWindow), 0x16, [IntPtr]1, [IntPtr]::Zero)
    $null = WaitUntil { -not (Get-Process stella-engine -ErrorAction SilentlyContinue) } 60
    Start-Sleep 5
    Remove-Item env:STELLA_LAUNCHER_ROOT

    Note '== Installed again, the way install.ps1 does it'
    New-Item -ItemType Directory -Force (Split-Path $installed) | Out-Null
    Copy-Item $Exe $installed
    $from = Open-Stella $installed
    Check-Place 'after the reinstall' $Version
    Check "Stella runs the person's own version again, with their change in it" ((Runs-Mine $from) -and (Test-Path "$app\packages\desktop-rune\my-change.txt"))
    Check 'their files are there' (Test-Path "$data\my-file.txt")
    Note "      it runs $((Get-Content "$root\slots.json" -Raw | ConvertFrom-Json | Select-Object mode, active, activePath, knownGood | ConvertTo-Json -Compress)); the person's commit is $mine"
    Screenshot 'reinstalled'
    $null = Close-Stella
    $from = Open-Stella $lnk
    Check 'and at the start after that' (Runs-Mine $from)
    $null = Close-Stella
}
try { Run-Check } catch { Check "the check ran to its end: $_" $false } finally {
    Stop-Process -Id $server.Id -ErrorAction SilentlyContinue
    if (Test-Path $log) { Copy-Item $log "$Out\launcher.log"; Copy-Item "$root\*.json" $Out -ErrorAction SilentlyContinue }
    Check "no console window showed ($([Win]::Consoles -join ', '))" ([Win]::Consoles.Count -eq 0)
    Note "$(if ($failed.Count) { "FAILED: $($failed -join '; ')" } else { 'All passed' })"
}
if ($failed.Count) { exit 1 }
