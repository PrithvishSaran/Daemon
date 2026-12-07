<#
.SYNOPSIS
  Installs daemon on Windows from this checkout or from an unpacked release archive (get.ps1 does
  that part): Node 24 if needed, the pinned DeepSeek Harness, dependencies, and daemon's home. Safe
  to run again; your data and sign-ins are kept.

.EXAMPLE
  git clone <daemon repository> C:\daemon\daemon
  powershell -ExecutionPolicy Bypass -File C:\daemon\daemon\install.ps1
#>
param(
  [switch]$NoPath
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$NodeVersion = '24.22.2'
$Repo = $PSScriptRoot
$Tools = Join-Path (Split-Path -Parent $Repo) '.tools'

function Test-NodeOk([string]$Exe) {
  if (-not $Exe -or -not (Test-Path -LiteralPath $Exe)) { return $false }
  $v = (& $Exe -p 'process.versions.node' 2>$null)
  if (-not $v) { return $false }
  $parts = $v.Split('.')
  return ([int]$parts[0] -gt 24) -or ([int]$parts[0] -eq 24 -and [int]$parts[1] -ge 9)
}

$node = Join-Path $Tools 'node\node.exe'
if (-not (Test-NodeOk $node)) {
  $onPath = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
  if (Test-NodeOk $onPath) {
    $node = $onPath
  } else {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
    $name = "node-v$NodeVersion-win-$arch"
    $base = "https://nodejs.org/dist/v$NodeVersion"
    $scratch = Join-Path ([IO.Path]::GetTempPath()) "daemon-node-$PID"
    New-Item -ItemType Directory -Force $scratch | Out-Null
    Write-Host "Fetching Node $NodeVersion ($arch) from nodejs.org"
    Invoke-WebRequest "$base/$name.zip" -OutFile (Join-Path $scratch "$name.zip") -UseBasicParsing
    Invoke-WebRequest "$base/SHASUMS256.txt" -OutFile (Join-Path $scratch 'SHASUMS256.txt') -UseBasicParsing
    $expected = (Select-String -Path (Join-Path $scratch 'SHASUMS256.txt') -Pattern " $name.zip$").Line.Split(' ')[0]
    $actual = (Get-FileHash (Join-Path $scratch "$name.zip") -Algorithm SHA256).Hash.ToLower()
    if (-not $expected -or $expected -ne $actual) { throw "Node download failed its checksum ($actual)" }
    Expand-Archive (Join-Path $scratch "$name.zip") -DestinationPath $scratch -Force
    New-Item -ItemType Directory -Force $Tools | Out-Null
    if (Test-Path (Join-Path $Tools 'node')) { Remove-Item -Recurse -Force (Join-Path $Tools 'node') }
    Move-Item (Join-Path $scratch $name) (Join-Path $Tools 'node')
    Remove-Item -Recurse -Force $scratch
    $node = Join-Path $Tools 'node\node.exe'
  }
}
# A release archive brings the harness built (its marker sits beside it); only a git checkout fetches it with git.
$releaseHarness = Test-Path -LiteralPath (Join-Path (Split-Path -Parent $Repo) 'deepseek-harness\.daemon-harness.json')
if (-not $releaseHarness -and -not (Get-Command git.exe -ErrorAction SilentlyContinue)) { throw 'git is not on PATH. Install Git for Windows (https://git-scm.com) and run this again.' }

& $node (Join-Path $Repo 'installer\src\main.ts') install
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if (-not $NoPath) {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $Repo)) {
    [Environment]::SetEnvironmentVariable('Path', ($(if ($userPath) { "$userPath;" } else { '' }) + $Repo), 'User')
    Write-Host "Added $Repo to your PATH: new terminals can run 'daemon'."
  }
}
Write-Host ''
Write-Host 'Next:  daemon setup    (sign in to a model)'
Write-Host '       daemon start    (then open the link it prints)'
