<#
.SYNOPSIS
  The one elevated install for the worker principal.
  Without -Apply it is a dry run: it prints every change it would make and changes nothing.

.DESCRIPTION
  With -Apply, in an elevated shell, after the owner's explicit yes:
    1. creates the standard local account dsh-hands, or resets its password on a re-run (random,
       never shown or stored on disk; only Task Scheduler holds it, for the hands task);
    2. adds an outbound-block firewall rule for that account's SID (every remote address except
       loopback), so the kernel's loopback egress proxy is its only way out;
    3. creates C:\ProgramData\dsh-hands with protected DACLs (SYSTEM and Administrators full on all):
       homes\ and daemon\ dsh-hands Modify, owner read; tickets\ dsh-hands and owner Modify (the
       host clones worktrees there); profiles\ owner Modify, dsh-hands read (workers cannot rewrite
       their own profile); corepack\ owner Modify, dsh-hands read, seeded from the owner's own
       Corepack cache (a worker home is fresh per Ticket and may not download, so pnpm and yarn run
       only from this copy);
    4. creates C:\Program Files\daemon\runtime\ with a protected DACL (SYSTEM and Administrators
       full, Users read and execute) and copies the pinned runtime into it (portable Node 24, the
       daemon repo, the dsh checkout), so no second account can rewrite what the supervisor runs;
    5. records the PATH baseline the boot audit compares against;
    6. registers the hands daemon task 'daemon-hands' as dsh-hands at startup, running the runtime
       copy with --root C:\ProgramData\dsh-hands.
  It never touches the owner's profile, ~/.dsh, ~/.daemon or the boot task.

.EXAMPLE
  .\install-hands.ps1                 # dry run (no elevation needed, nothing changes)
  .\install-hands.ps1 -Apply          # elevated, only after the owner's yes
#>
param(
  [string]$Account = 'dsh-hands',
  [string]$Owner = "$env:USERDOMAIN\$env:USERNAME",
  [string]$DataRoot = 'C:\ProgramData\dsh-hands',
  [string]$RuntimeRoot = 'C:\Program Files\daemon\runtime',
  [string]$NodeDir = $(if ($node = Get-Command node.exe -ErrorAction SilentlyContinue) { Split-Path -Parent $node.Source }),
  [string]$DaemonRepo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$HarnessRepo = $(if ($env:DAEMON_HARNESS) { $env:DAEMON_HARNESS } else { Join-Path (Split-Path -Parent $DaemonRepo) 'deepseek-harness' }),
  [string]$FirewallRule = 'daemon: dsh-hands outbound block',
  [string]$TaskName = 'daemon-hands',
  [string]$CorepackSource = $(if ($env:COREPACK_HOME) { $env:COREPACK_HOME } else { Join-Path $env:LOCALAPPDATA 'node\corepack' }),
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'

function Test-Elevated {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

foreach ($dir in @($NodeDir, $DaemonRepo, $HarnessRepo)) {
  if (-not (Test-Path -LiteralPath $dir)) { throw "Not found: $dir" }
}

$handsEntry = Join-Path $DaemonRepo 'hands-daemon\src\main.ts'
$existing = Get-LocalUser -Name $Account -ErrorAction SilentlyContinue
$ruleExists = @(Get-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue).Count -gt 0
# Every remote address except loopback (127.0.0.0/8, ::1): the proxy listens on loopback.
$remote = @('0.0.0.0-126.255.255.255', '128.0.0.0-255.255.255.255', '::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')

$plan = @(
  "1. Account      $Account (standard local user, not an administrator)$(if ($existing) { ' - exists, kept' } else { '' })"
  "2. Firewall     '$FirewallRule': block outbound for $Account's SID to $($remote -join ', ')$(if ($ruleExists) { ' - exists, kept' } else { '' })"
  "3. Data         $DataRoot\{sessions,daemon}: protected DACL - SYSTEM, Administrators: Full; ${Account}: Modify; ${Owner}: Read"
  "                $DataRoot\homes: ${Account}: Full, ${Owner}: Read; $DataRoot\tickets: ${Account}: Full, ${Owner}: Modify (the dsh sandbox labels the folders it confines into)"
  "                $DataRoot\profiles: ${Owner}: Modify, ${Account}: Read"
  "                $DataRoot\corepack: ${Owner}: Modify, ${Account}: Read; seeded from $CorepackSource$(if (-not (Test-Path -LiteralPath $CorepackSource)) { ' - missing, left empty' } else { '' })"
  "4. Runtime      $RuntimeRoot\{node24,daemon,deepseek-harness}: protected DACL - SYSTEM, Administrators: Full; Users: Read & execute"
  "                copy $NodeDir, $DaemonRepo and $HarnessRepo (no .git, no node_modules), then relink each with pnpm install --prefer-offline --frozen-lockfile"
  "5. PATH         baseline written to $DataRoot\path-baseline.txt"
  "6. Hands task   grant $Account 'Log on as a batch job', register '$TaskName' as $Account at startup: $RuntimeRoot\node24\node.exe $RuntimeRoot\daemon\hands-daemon\src\main.ts --harness $RuntimeRoot\deepseek-harness --root $DataRoot"
)

if (-not $Apply) {
  'DRY RUN: the elevated install would make these changes (nothing changed):'
  $plan
  'Not touched: the owner profile, ~/.dsh, ~/.daemon, the daemon-supervisor boot task.'
  exit 0
}

if (-not (Test-Elevated)) { throw 'The worker-principal install needs an elevated shell, after the owner approves it.' }

# 1. Account. The password is random, set on every run, used once to register the hands task (6),
#    and never written anywhere; only Task Scheduler keeps it.
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$plainPassword = [Convert]::ToBase64String($bytes) + 'aA1!'
$password = ConvertTo-SecureString $plainPassword -AsPlainText -Force
if (-not $existing) {
  New-LocalUser -Name $Account -Password $password -PasswordNeverExpires -UserMayNotChangePassword `
    -Description 'daemon worker principal' | Out-Null
} else {
  Set-LocalUser -Name $Account -Password $password
}
Remove-Variable bytes
$sid = (Get-LocalUser -Name $Account).SID.Value

# 2. Firewall.
if (-not $ruleExists) {
  New-NetFirewallRule -DisplayName $FirewallRule -Direction Outbound -Action Block -Profile Any `
    -RemoteAddress $remote -LocalUser "D:(A;;CC;;;$sid)" | Out-Null
}

function Set-ProtectedAcl([string]$Path, [object[]]$Rules) {
  New-Item -ItemType Directory -Force -Path $Path | Out-Null
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in $Rules) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($rule[0], $rule[1], 'ContainerInherit, ObjectInherit', 'None', 'Allow')))
  }
  Set-Acl -LiteralPath $Path -AclObject $acl
}

# 3. Data folders.
$admin = @(@('NT AUTHORITY\SYSTEM', 'FullControl'), @('BUILTIN\Administrators', 'FullControl'))
Set-ProtectedAcl $DataRoot ($admin + @(, @($Account, 'ReadAndExecute')) + @(, @($Owner, 'ReadAndExecute')))
foreach ($sub in @('sessions', 'daemon')) {
  Set-ProtectedAcl (Join-Path $DataRoot $sub) ($admin + @(, @($Account, 'Modify')) + @(, @($Owner, 'ReadAndExecute')))
}
# Full control on the worker's own folders: dsh's Windows sandbox grants its sandbox write on the
# workspace and the private temp folder and sets their Low mandatory label, which needs WRITE_OWNER
# (an owner's implicit rights are only READ_CONTROL and WRITE_DAC; with Modify the grant fails).
Set-ProtectedAcl (Join-Path $DataRoot 'homes') ($admin + @(, @($Account, 'FullControl')) + @(, @($Owner, 'ReadAndExecute')))
Set-ProtectedAcl (Join-Path $DataRoot 'tickets') ($admin + @(, @($Account, 'FullControl')) + @(, @($Owner, 'Modify')))
Set-ProtectedAcl (Join-Path $DataRoot 'profiles') ($admin + @(, @($Account, 'ReadAndExecute')) + @(, @($Owner, 'Modify')))
# Corepack's cache: read-only to the worker, which gets it as COREPACK_HOME (hands-daemon children.ts).
$corepack = Join-Path $DataRoot 'corepack'
Set-ProtectedAcl $corepack ($admin + @(, @($Account, 'ReadAndExecute')) + @(, @($Owner, 'Modify')))
if (Test-Path -LiteralPath $CorepackSource) {
  # Data only: the copies inherit the protected folder's DACL, not the owner's.
  robocopy $CorepackSource $corepack /MIR /XJ /COPY:DAT /NFL /NDL /NJH /NJS | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy $CorepackSource failed with exit code $LASTEXITCODE" }
}

# 4. Runtime.
Set-ProtectedAcl $RuntimeRoot @(@('NT AUTHORITY\SYSTEM', 'FullControl'), @('BUILTIN\Administrators', 'FullControl'), @('BUILTIN\Users', 'ReadAndExecute'))
function Copy-Tree([string]$From, [string]$To, [string[]]$Skip) {
  # node_modules holds pnpm junctions; robocopy would follow them, so it is skipped and relinked.
  robocopy $From $To /MIR /XJ /XD @Skip /NFL /NDL /NJH /NJS | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy $From failed with exit code $LASTEXITCODE" }
}
Copy-Tree $NodeDir (Join-Path $RuntimeRoot 'node24') @('.git')
Copy-Tree $HarnessRepo (Join-Path $RuntimeRoot 'deepseek-harness') @('.git', 'node_modules')
Copy-Tree $DaemonRepo (Join-Path $RuntimeRoot 'daemon') @('.git', 'node_modules')
$env:Path = "$(Join-Path $RuntimeRoot 'node24');$env:Path"
$env:CI = 'true'
foreach ($tree in @('deepseek-harness', 'daemon')) {
  Push-Location (Join-Path $RuntimeRoot $tree)
  # Never wait on a question in the elevated window (pnpm asks before purging node_modules).
  try { pnpm install --prefer-offline --frozen-lockfile --config.confirm-modules-purge=false; if ($LASTEXITCODE -ne 0) { throw "pnpm install failed in $tree" } } finally { Pop-Location }
}

# 5. PATH baseline.
# The raw registry value: an expanded PATH that contains %PATH% differs with every reader's own PATH.
# No BOM: Windows PowerShell 5.1's -Encoding utf8 writes one.
$rawPath = (Get-Item 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
[IO.File]::WriteAllText((Join-Path $DataRoot 'path-baseline.txt'), $rawPath, (New-Object Text.UTF8Encoding($false)))

# 6. Hands task: the runtime copy, as dsh-hands, at startup, whether or not anyone is logged on.
#    A password task logs on as a batch job; Register-ScheduledTask does not grant that right, and
#    without it every start fails with ERROR_LOGON_TYPE_NOT_GRANTED (0x80070569).
function Grant-BatchLogon([string]$Sid) {
  $dir = Join-Path $env:TEMP "daemon-secpol-$PID"
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  try {
    $inf = Join-Path $dir 'rights.inf'
    secedit /export /cfg $inf /areas USER_RIGHTS | Out-Null
    $line = Get-Content -LiteralPath $inf | Where-Object { $_ -match '^SeBatchLogonRight\s*=' }
    if ($line -and $line -match "\*$Sid(,|$)") { return }
    $entry = if ($line) { "$line,*$Sid" } else { "SeBatchLogonRight = *$Sid" }
    # Only the rights listed here are configured; every other right stays as it is.
    Set-Content -LiteralPath $inf -Encoding Unicode -Value @('[Unicode]', 'Unicode=yes', '[Version]', 'signature="$CHICAGO$"', 'Revision=1', '[Privilege Rights]', $entry)
    secedit /configure /db (Join-Path $dir 'rights.sdb') /cfg $inf /areas USER_RIGHTS | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "secedit failed with exit code $LASTEXITCODE" }
  } finally {
    Remove-Item -LiteralPath $dir -Recurse -Force
  }
}
Grant-BatchLogon $sid
$runtimeNode = Join-Path $RuntimeRoot 'node24\node.exe'
$entry = Join-Path $RuntimeRoot 'daemon\hands-daemon\src\main.ts'
$harness = Join-Path $RuntimeRoot 'deepseek-harness'
$action = New-ScheduledTaskAction -Execute $runtimeNode -Argument "`"$entry`" --harness `"$harness`" --root `"$DataRoot`"" -WorkingDirectory $harness
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -User $Account -Password $plainPassword -RunLevel Limited -Force | Out-Null
Remove-Variable plainPassword, password
'Applied:'
$plan
