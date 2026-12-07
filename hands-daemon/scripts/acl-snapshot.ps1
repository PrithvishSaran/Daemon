<#
.SYNOPSIS
  Read-only input for the boot audit: the worker account and its groups, the ACL of each
  path, and the machine PATH with its recorded baseline. Prints one JSON object; changes nothing.
#>
param(
  [string]$Account = 'dsh-hands',
  [string]$DataRoot = 'C:\ProgramData\dsh-hands',
  # Comma-separated: -File passes every argument as one string.
  [string]$Secrets = '',
  [string]$Protected = ''
)

$ErrorActionPreference = 'Stop'

function Get-PathAcl([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return @{ path = $Path; exists = $false; entries = @() } }
  $entries = foreach ($rule in (Get-Acl -LiteralPath $Path).Access) {
    $sid = try { $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $rule.IdentityReference.Value }
    @{ identity = $rule.IdentityReference.Value; sid = $sid; rights = [int64]([int]$rule.FileSystemRights -band 0xFFFFFFFFL); type = "$($rule.AccessControlType)" }
  }
  @{ path = $Path; exists = $true; entries = @($entries) }
}

$user = Get-LocalUser -Name $Account -ErrorAction SilentlyContinue
$groups = @()
if ($user) {
  foreach ($group in Get-LocalGroup) {
    $members = @(Get-LocalGroupMember -Group $group -ErrorAction SilentlyContinue | ForEach-Object { $_.SID.Value })
    if ($members -contains $user.SID.Value) { $groups += $group.SID.Value }
  }
}
$baselineFile = Join-Path $DataRoot 'path-baseline.txt'

@{
  account = @{ name = $Account; exists = [bool]$user; sid = $(if ($user) { $user.SID.Value } else { $null }); groupSids = @($groups) }
  secrets = @($Secrets -split ',' | Where-Object { $_ } | ForEach-Object { Get-PathAcl $_ })
  protected = @($Protected -split ',' | Where-Object { $_ } | ForEach-Object { Get-PathAcl $_ })
  path = @{
    current = (Get-Item 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
    baseline = $(if (Test-Path -LiteralPath $baselineFile) { (Get-Content -LiteralPath $baselineFile -Raw).Trim() } else { $null })
  }
} | ConvertTo-Json -Depth 6 -Compress
