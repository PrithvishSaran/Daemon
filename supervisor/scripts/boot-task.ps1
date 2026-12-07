<#
.SYNOPSIS
  Registers (or with -DryRun only describes) the Task Scheduler task that starts the daemon
  supervisor at boot, whether or not anyone is logged on (S4U).

.DESCRIPTION
  The supervisor is the task's long-lived process, so "restart on failure" watches the right
  process. S4U stores no password. Registering a boot-trigger task needs an elevated shell, and is
  done only after the owner approves it. -DryRun needs no elevation and changes nothing.

.EXAMPLE
  .\boot-task.ps1 -DryRun
  .\boot-task.ps1              # elevated, after approval
  .\boot-task.ps1 -Unregister  # elevated
#>
param(
  [string]$TaskName = 'daemon-supervisor',
  [string]$NodePath = (Get-Command node.exe -ErrorAction SilentlyContinue).Source,
  [string]$SupervisorScript = (Join-Path $PSScriptRoot '..\src\main.ts'),
  [string]$UserId = "$env:USERDOMAIN\$env:USERNAME",
  [switch]$DryRun,
  [switch]$Unregister
)

$ErrorActionPreference = 'Stop'

function Test-Elevated {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($Unregister) {
  if ($DryRun) { "DRY RUN: would unregister task '$TaskName'"; exit 0 }
  if (-not (Test-Elevated)) { throw 'Unregistering the boot task needs an elevated shell.' }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  "Unregistered task '$TaskName'"
  exit 0
}

if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath)) { throw "Node not found: '$NodePath' (pass -NodePath)" }
if (-not (Test-Path -LiteralPath $SupervisorScript)) { throw "Supervisor not found: $SupervisorScript" }
$SupervisorScript = (Resolve-Path -LiteralPath $SupervisorScript).Path
$workDir = Split-Path -Parent (Split-Path -Parent $SupervisorScript)

$action = New-ScheduledTaskAction -Execute $NodePath -Argument "`"$SupervisorScript`"" -WorkingDirectory $workDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -MultipleInstances IgnoreNew
$task = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description "daemon: starts the supervisor (kernel, then dsh host) at boot. See $workDir."

$summary = @(
  "Task:        $TaskName"
  "Run as:      $($principal.UserId)"
  "LogonType:   $($principal.LogonType)"
  "RunLevel:    $($principal.RunLevel)"
  "Trigger:     AtStartup"
  "Execute:     $($action.Execute) $($action.Arguments)"
  "WorkingDir:  $($action.WorkingDirectory)"
  "Restart:     every $($settings.RestartInterval), up to $($settings.RestartCount) times"
  "TimeLimit:   $($settings.ExecutionTimeLimit) (none)"
  "Instances:   $($settings.MultipleInstances)"
)

if ($DryRun) {
  'DRY RUN: would register this task (nothing changed):'
  $summary
  exit 0
}

if (-not (Test-Elevated)) { throw 'Registering a boot task needs an elevated shell (after the owner approves it).' }
Register-ScheduledTask -TaskName $TaskName -InputObject $task | Out-Null
'Registered:'
$summary
