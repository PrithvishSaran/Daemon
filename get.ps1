# Installs daemon on Windows from its newest release, with no git and no build:
#
#   irm https://github.com/__DAEMON_REPOSITORY__/releases/latest/download/get.ps1 | iex
#
# Downloads daemon.tar.gz, checks its SHA-256, unpacks it to %LOCALAPPDATA%\daemon and runs its
# install.ps1 (which fetches Node 24 when needed). Run it again later to update. Your data stays in
# ~\.daemon. Settings: DAEMON_PREFIX (install folder), DAEMON_REPOSITORY, DAEMON_RELEASE_URL, and
# DAEMON_NO_PATH=1 to leave your PATH alone.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Repository = if ($env:DAEMON_REPOSITORY) { $env:DAEMON_REPOSITORY } else { '__DAEMON_REPOSITORY__' }
$Base = if ($env:DAEMON_RELEASE_URL) { $env:DAEMON_RELEASE_URL.TrimEnd('/') } else { "https://github.com/$Repository/releases/latest/download" }
$Prefix = if ($env:DAEMON_PREFIX) { $env:DAEMON_PREFIX } else { Join-Path $env:LOCALAPPDATA 'daemon' }
$Repo = Join-Path $Prefix 'daemon'

# Scripts this installs are not signed; allow them for this PowerShell window only.
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force

if (Test-Path -LiteralPath (Join-Path $Repo 'daemon.cmd')) {
  Write-Host "daemon is already installed in $Prefix; updating it."
  & (Join-Path $Repo 'daemon.cmd') update
  return
}

$scratch = Join-Path ([IO.Path]::GetTempPath()) "daemon-get-$PID"
New-Item -ItemType Directory -Force $scratch | Out-Null
try {
  $archive = Join-Path $scratch 'daemon.tar.gz'
  Write-Host "Downloading daemon from $Base"
  Invoke-WebRequest "$Base/daemon.tar.gz" -OutFile $archive -UseBasicParsing
  # Saved to a file: PowerShell 5.1 hands back an unknown content type as bytes, not text.
  Invoke-WebRequest "$Base/daemon.tar.gz.sha256" -OutFile "$archive.sha256" -UseBasicParsing
  $expected = ((Get-Content -Raw "$archive.sha256").Trim() -split '\s+')[0].ToLower()
  $actual = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLower()
  if ($expected -ne $actual) { throw "The download does not match its checksum ($actual); nothing was installed." }
  New-Item -ItemType Directory -Force $Prefix | Out-Null
  # Windows' own tar (Windows 10 1803 and later); Git for Windows' tar on PATH misreads C:\ paths.
  & (Join-Path $env:SystemRoot 'System32\tar.exe') -xzf $archive -C $Prefix
  if ($LASTEXITCODE -ne 0) { throw "Unpacking $archive failed." }
} finally {
  Remove-Item -Recurse -Force $scratch -ErrorAction SilentlyContinue
}

if ($env:DAEMON_NO_PATH) { & (Join-Path $Repo 'install.ps1') -NoPath } else { & (Join-Path $Repo 'install.ps1') }
$env:Path = "$env:Path;$Repo"
