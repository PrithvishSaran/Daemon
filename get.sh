#!/bin/sh
# Installs daemon on Linux from its newest release, with no git and no build:
#
#   curl -fsSL https://github.com/__DAEMON_REPOSITORY__/releases/latest/download/get.sh | sh
#
# Downloads daemon.tar.gz, checks its SHA-256, unpacks it to ~/.local/share/daemon and runs its
# install.sh (which fetches Node 24 when needed). Run it again later to update. Your data stays in
# ~/.daemon. Settings: DAEMON_PREFIX (install folder), DAEMON_REPOSITORY, DAEMON_RELEASE_URL.
set -eu

repository=${DAEMON_REPOSITORY:-__DAEMON_REPOSITORY__}
base=${DAEMON_RELEASE_URL:-https://github.com/$repository/releases/latest/download}
base=${base%/}
prefix=${DAEMON_PREFIX:-$HOME/.local/share/daemon}
repo="$prefix/daemon"

if [ -x "$repo/daemon" ]; then
  echo "daemon is already installed in $prefix; updating it."
  exec "$repo/daemon" update
fi

fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -q "$1" -O "$2"
  else echo "Install curl or wget, then run this again." >&2; exit 1; fi
}
command -v tar >/dev/null 2>&1 || { echo "Install tar, then run this again." >&2; exit 1; }

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
echo "Downloading daemon from $base"
fetch "$base/daemon.tar.gz" "$scratch/daemon.tar.gz"
fetch "$base/daemon.tar.gz.sha256" "$scratch/daemon.tar.gz.sha256"
expected=$(cut -d' ' -f1 "$scratch/daemon.tar.gz.sha256")
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$scratch/daemon.tar.gz" | cut -d' ' -f1)
else actual=$(shasum -a 256 "$scratch/daemon.tar.gz" | cut -d' ' -f1); fi
[ "$expected" = "$actual" ] || { echo "The download does not match its checksum ($actual); nothing was installed." >&2; exit 1; }

mkdir -p "$prefix"
tar -xzf "$scratch/daemon.tar.gz" -C "$prefix"
sh "$repo/install.sh"
