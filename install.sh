#!/bin/sh
# Installs daemon on Linux or macOS from this checkout or from an unpacked release archive (get.sh
# does that part): Node 24 if needed, the pinned DeepSeek Harness, dependencies, and daemon's home.
# Safe to run again; your data and sign-ins are kept.
#
#   git clone <daemon repository> ~/daemon/daemon && ~/daemon/daemon/install.sh
set -eu

NODE_VERSION=24.22.2
repo=$(cd "$(dirname "$0")" && pwd -P)
tools="$(dirname "$repo")/.tools"

node_ok() {
  [ -x "$1" ] || command -v "$1" >/dev/null 2>&1 || return 1
  "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>24||(a===24&&b>=9)?0:1)' 2>/dev/null
}

node="$tools/node/bin/node"
if ! node_ok "$node"; then
  if node_ok node; then
    node=$(command -v node)
  else
    case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;; esac
    case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) echo "Unsupported CPU: $(uname -m)" >&2; exit 1 ;; esac
    name="node-v$NODE_VERSION-$os-$arch"
    base="https://nodejs.org/dist/v$NODE_VERSION"
    scratch=$(mktemp -d)
    echo "Fetching Node $NODE_VERSION ($os-$arch) from nodejs.org"
    curl -fsSL "$base/$name.tar.gz" -o "$scratch/$name.tar.gz"
    curl -fsSL "$base/SHASUMS256.txt" -o "$scratch/SHASUMS256.txt"
    expected=$(grep " $name.tar.gz\$" "$scratch/SHASUMS256.txt" | cut -d' ' -f1)
    if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$scratch/$name.tar.gz" | cut -d' ' -f1)
    else actual=$(shasum -a 256 "$scratch/$name.tar.gz" | cut -d' ' -f1); fi
    [ -n "$expected" ] && [ "$expected" = "$actual" ] || { echo "Node download failed its checksum" >&2; exit 1; }
    mkdir -p "$tools"
    rm -rf "$tools/node"
    tar -xzf "$scratch/$name.tar.gz" -C "$scratch"
    mv "$scratch/$name" "$tools/node"
    rm -rf "$scratch"
    node="$tools/node/bin/node"
  fi
fi
# A release archive brings the harness built (its marker sits beside it); only a git checkout fetches it with git.
if [ ! -f "$(dirname "$repo")/deepseek-harness/.daemon-harness.json" ]; then
  command -v git >/dev/null 2>&1 || { echo "git is not on PATH. Install git and run this again." >&2; exit 1; }
fi

"$node" "$repo/installer/src/main.ts" install

chmod +x "$repo/daemon"
mkdir -p "$HOME/.local/bin"
ln -sf "$repo/daemon" "$HOME/.local/bin/daemon"
echo "Linked $HOME/.local/bin/daemon (make sure ~/.local/bin is on your PATH)."
echo
echo "Next:  daemon setup    (sign in to a model)"
echo "       daemon start    (then open the link it prints)"
