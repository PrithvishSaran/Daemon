#!/bin/sh
# Lets a worker's own dev server answer the browser on an install made before this rule existed.
# One firewall line: on loopback, the worker's account may send replies on connections someone else
# opened to it. It still cannot open a connection to anything but the three fixed ports.
# Without --apply it is a dry run and changes nothing. With --apply, as root, it validates the new
# rule, loads it, records it for the boot audit, and restarts the worker service.
#
#   sh allow-worker-servers.sh           # dry run
#   sudo sh allow-worker-servers.sh --apply

set -eu

RULE=${RULE:-/etc/nftables.d/dsh-hands.nft}
ETC=${ETC:-/etc/dsh-hands}
SYSTEMCTL=${SYSTEMCTL:-systemctl}
NFT=${NFT:-/usr/sbin/nft}
LINE='    meta skuid "dsh-hands" oifname "lo" ct direction reply accept'

sha() { sha256sum | cut -d' ' -f1; }

[ -f "$RULE" ] || { echo "$RULE not found: the worker principal is not installed here" >&2; exit 1; }
if grep -qF 'ct direction reply accept' "$RULE"; then
  echo "already allowed; nothing to do"
  exit 0
fi

NEXT=$(mktemp)
trap 'rm -f "$NEXT"' EXIT
awk -v line="$LINE" '/meta skuid "dsh-hands" reject/ { print line } { print }' "$RULE" > "$NEXT"
grep -qF 'ct direction reply accept' "$NEXT" || { echo "$RULE does not have the expected reject line; changing nothing" >&2; exit 1; }

if [ "${1:-}" != "--apply" ]; then
  echo "dry run: this line would go before the reject rule in $RULE:"
  echo "$LINE"
  echo "run again with --apply, as root, to make the change"
  exit 0
fi

[ "$(id -u)" = 0 ] || { echo "--apply needs root" >&2; exit 1; }
"$NFT" -c -f "$NEXT"
OLD_HASH=$(sha < "$RULE")
cat "$NEXT" > "$RULE"
"$NFT" -f "$RULE"
NEW_HASH=$(sha < "$RULE")
{ "$NFT" list table inet dsh_hands | sha; echo "$NEW_HASH"; } > "$ETC/firewall.sha256"
chmod 0600 "$ETC/firewall.sha256"
sed -i "s/$OLD_HASH/$NEW_HASH/" "$ETC/baseline.json"
"$SYSTEMCTL" restart dsh-hands-audit.service dsh-hands.service
echo "done: a worker's dev server can now answer the browser"
