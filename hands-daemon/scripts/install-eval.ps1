<#
.SYNOPSIS
  The learner's evaluation folder under its own account.
  Without -Apply it is a dry run: it prints every change it would make and changes nothing.

.DESCRIPTION
  Held-out replays (and, for Evolve, canaries and the locked evaluator) must be out of the reach of
  anything a worker can run. With -Apply, in an elevated shell, after the owner's explicit yes:
    1. creates the standard local account dsh-eval, or resets its password on a re-run (random,
       never shown or stored on disk; only a future evaluator task would hold it);
    2. creates C:\ProgramData\dsh-eval\eval with a protected DACL: SYSTEM and Administrators full,
       dsh-eval Modify, the owner Modify (the host freezes held-out replays there), and an explicit
       Deny of read and execute for dsh-hands, so no worker leg can read a holdout;
    3. moves an existing <DAEMON_HOME>\os\learn\eval into it, if there is one, and leaves a note
       saying where it went.
  The owner then points daemon at it with policy/pending.yaml (learner.evalDir). It never touches
  the owner's profile, ~/.dsh, the boot task or the hands account's own folders.

.EXAMPLE
  .\install-eval.ps1                 # dry run (no elevation needed, nothing changes)
  .\install-eval.ps1 -Apply          # elevated, only after the owner's yes
#>
param(
  [string]$Account = 'dsh-eval',
  [string]$HandsAccount = 'dsh-hands',
  [string]$Owner = "$env:USERDOMAIN\$env:USERNAME",
  [string]$EvalRoot = 'C:\ProgramData\dsh-eval',
  [string]$DaemonHome = (Join-Path $env:USERPROFILE '.daemon'),
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'

function Test-Elevated {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

$evalDir = Join-Path $EvalRoot 'eval'
$oldEval = Join-Path $DaemonHome 'os\learn\eval'
$existing = Get-LocalUser -Name $Account -ErrorAction SilentlyContinue
$handsExists = $null -ne (Get-LocalUser -Name $HandsAccount -ErrorAction SilentlyContinue)

$plan = @(
  "1. Account      $Account (standard local user, not an administrator)$(if ($existing) { ' - exists, password reset' } else { '' })"
  "2. Folder       $evalDir, protected DACL: SYSTEM, Administrators full; $Account Modify; $Owner Modify; $HandsAccount Deny read$(if (-not $handsExists) { " ($HandsAccount does not exist yet: the Deny is added by name once it does; re-run after install-hands.ps1)" } else { '' })"
  "3. Move         $(if (Test-Path -LiteralPath $oldEval) { "$oldEval -> $evalDir" } else { "nothing to move ($oldEval does not exist)" })"
  "4. Then         policy/pending.yaml:  learner: { evalDir: '$evalDir' }"
)

if (-not $Apply) {
  Write-Output 'DRY RUN: would make these changes (nothing changed):'
  $plan | ForEach-Object { Write-Output $_ }
  exit 0
}

if (-not (Test-Elevated)) { throw 'Run this elevated (Administrator) to apply.' }

Add-Type -AssemblyName System.Web
$password = ConvertTo-SecureString ([System.Web.Security.Membership]::GeneratePassword(32, 6)) -AsPlainText -Force
if ($existing) { Set-LocalUser -Name $Account -Password $password } else {
  New-LocalUser -Name $Account -Password $password -PasswordNeverExpires -UserMayNotChangePassword -Description 'daemon learner evaluator (no logon)' | Out-Null
}

New-Item -ItemType Directory -Force -Path $evalDir | Out-Null
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$none = [System.Security.AccessControl.PropagationFlags]::None
foreach ($full in @('NT AUTHORITY\SYSTEM', 'BUILTIN\Administrators')) {
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($full, 'FullControl', $inherit, $none, 'Allow')))
}
foreach ($modify in @($Account, $Owner)) {
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($modify, 'Modify', $inherit, $none, 'Allow')))
}
if ($handsExists) {
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($HandsAccount, 'ReadAndExecute', $inherit, $none, 'Deny')))
}
Set-Acl -LiteralPath $evalDir -AclObject $acl

if (Test-Path -LiteralPath $oldEval) {
  Get-ChildItem -LiteralPath $oldEval -Force | Move-Item -Destination $evalDir
  Set-Content -LiteralPath (Join-Path $oldEval 'MOVED.txt') -Value "Held-out replays moved to $evalDir by install-eval.ps1" -Encoding ascii
}

Write-Output 'Applied:'
$plan | ForEach-Object { Write-Output $_ }
