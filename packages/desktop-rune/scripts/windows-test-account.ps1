param(
  [Parameter(Mandatory = $true)][string]$Store,
  [string]$Name = 'stella-test-copy'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
Add-Type -AssemblyName System.Security

function Invoke-Native([string]$What, [scriptblock]$Command) {
  $out = & $Command 2>&1
  if ($LASTEXITCODE -ne 0) { throw "$What failed (exit $LASTEXITCODE): $(($out | Out-String).Trim())" }
}

try {
  $pinned = $null
  if (Test-Path -LiteralPath $Store) {
    try { $pinned = (Get-Content -LiteralPath $Store -Raw | ConvertFrom-Json).sid } catch { $pinned = $null }
  }
  $existing = Get-LocalUser -Name $Name -ErrorAction SilentlyContinue
  if ($existing -and (-not $pinned -or $existing.SID.Value -ne $pinned)) {
    throw "a local account named $Name already exists (SID $($existing.SID.Value)) and this setup didn't make it (the record at $Store doesn't pin it). Remove that account or pick another -Name; nothing was changed."
  }

  $bytes = New-Object byte[] 30
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  # Base64 of random bytes, plus one of each class so any password-complexity policy accepts it.
  $plain = ([Convert]::ToBase64String($bytes) -replace '[+/=]', 'x') + 'Aa1!'
  $secure = ConvertTo-SecureString $plain -AsPlainText -Force

  if ($existing) {
    Set-LocalUser -Name $Name -Password $secure -PasswordNeverExpires $true -UserMayChangePassword $false
    Enable-LocalUser -Name $Name
  } else {
    New-LocalUser -Name $Name -Password $secure -PasswordNeverExpires -AccountNeverExpires -UserMayNotChangePassword `
      -FullName 'Stella test copy' -Description 'Runs Stella test copies away from your files' | Out-Null
  }
  $user = Get-LocalUser -Name $Name
  $sid = $user.SID.Value

  # Users (by SID: the group's name is localized) gives it the right to log on interactively; nothing more.
  $groupsOf = {
    $adsi = [ADSI]"WinNT://$env:COMPUTERNAME/$Name,user"
    @($adsi.psbase.Invoke('Groups') | ForEach-Object {
      (New-Object Security.Principal.SecurityIdentifier([byte[]]$_.GetType().InvokeMember('objectSid', 'GetProperty', $null, $_, $null), 0)).Value
    })
  }
  if (-not ((& $groupsOf) -contains 'S-1-5-32-545')) { Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user.SID }
  $groups = @(& $groupsOf | Sort-Object -Unique)
  if ($groups.Count -ne 1 -or $groups[0] -ne 'S-1-5-32-545') { throw "$Name must be in Users only, but it is in: $($groups -join ', ')" }

  $list = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
  New-Item -Path $list -Force | Out-Null
  New-ItemProperty -Path $list -Name $Name -Value 0 -PropertyType DWord -Force | Out-Null

  $denied = @()
  $public = Join-Path $env:SystemDrive 'Users\Public'
  $oneDriveTemp = Join-Path $env:SystemDrive 'OneDriveTemp'
  $drives = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object { $_.DeviceID -ne $env:SystemDrive } | ForEach-Object { "$($_.DeviceID)\" })
  foreach ($place in @($public, $oneDriveTemp) + $drives) {
    if (-not (Test-Path -LiteralPath $place)) { continue }
    Invoke-Native "closing $place to $Name" { icacls.exe $place /deny "*${sid}:(OI)(CI)(RX)" /C /Q }
    $denied += $place
  }

  $protected = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($plain), $null, 'CurrentUser')
  $plain = $null
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Store) | Out-Null
  $record = [ordered]@{ user = $Name; sid = $sid; password = [Convert]::ToBase64String($protected); denied = $denied; createdAt = (Get-Date).ToUniversalTime().ToString('o') }
  [IO.File]::WriteAllText($Store, ($record | ConvertTo-Json -Compress))
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  Invoke-Native "making $Store private" { icacls.exe $Store /inheritance:r /grant:r "*${me}:F" '*S-1-5-18:F' /Q }
  Write-Output "ok $Name $sid"
  exit 0
} catch {
  [Console]::Error.WriteLine("windows-test-account: $($_.Exception.Message)")
  exit 1
}
