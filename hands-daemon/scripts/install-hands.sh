#!/bin/sh
# The one root install for the Linux worker principal: the Linux
# counterpart of install-hands.ps1. Without --apply it is a dry run: it prints every change and every
# file it would write, and changes nothing. With --apply, as root, after the owner's yes:
#   1. the system user dsh-hands: no login shell, locked password, its own group and no other;
#   2. /var/lib/dsh-hands: homes/, sessions/ and daemon/ belong to dsh-hands and the service user
#      reads them through ACL entries; tickets/ is writable by both through default ACLs; profiles/
#      library/ and corepack/ (seeded from the service user's Corepack cache) belong to the service
#      user and are read-only for dsh-hands;
#   3. the service user's home 0700 and its credential store 0600, with no entry for dsh-hands;
#   4. no write bit for anyone but the service user on the runtime and the Node folder;
#   5. the egress rule /etc/nftables.d/dsh-hands.nft (that uid may reach TCP on loopback at the three
#      fixed ports, nothing else, DNS included), loaded by its own unit dsh-hands-firewall.service;
#      it never flushes the machine's other rules (ufw, the other tenant's);
#   6. dsh-hands-audit.service, a root one-shot that compares the loaded table with the install, and
#      dsh-hands.service, which requires it and runs sandboxed;
#   7. the baseline /etc/dsh-hands/baseline.json the kernel's audit compares against.
# It never touches the daemon's own units, os.db or the grant.
#
#   sh install-hands.sh --service-user daemon --hide /srv/other-app           # dry run
#   sudo sh install-hands.sh --service-user daemon --hide /srv/other-app --apply

set -eu

ACCOUNT=dsh-hands
DATA=/var/lib/dsh-hands
ETC=/etc/dsh-hands
LIB=/usr/local/lib/dsh-hands
UNITS=/etc/systemd/system
RULE=/etc/nftables.d/dsh-hands.nft
SERVICE_USER=${SUDO_USER:-}
SERVICE_HOME=
RUNTIME=/opt/daemonapp
NODE_DIR=
PORTS=47801,47802,47803
HIDE=
APPLY=0
MEMORY=2G
TASKS=256

usage() {
  echo "usage: install-hands.sh --service-user NAME [--service-home DIR] [--runtime DIR] [--node DIR]" >&2
  echo "                        [--ports PROXY,BATON,BROKER] [--hide PATH]... [--apply]" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case $1 in
    --service-user) SERVICE_USER=$2; shift 2 ;;
    --service-home) SERVICE_HOME=$2; shift 2 ;;
    --runtime) RUNTIME=$2; shift 2 ;;
    --node) NODE_DIR=$2; shift 2 ;;
    --ports) PORTS=$2; shift 2 ;;
    --hide) HIDE="$HIDE $2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    *) usage ;;
  esac
done

[ -n "$SERVICE_USER" ] || usage
case $PORTS in
  *[!0-9,]* | *,*,*,* ) echo "--ports takes three port numbers: PROXY,BATON,BROKER" >&2; exit 2 ;;
esac
PROXY_PORT=$(echo "$PORTS" | cut -d, -f1)
BATON_PORT=$(echo "$PORTS" | cut -d, -f2)
BROKER_PORT=$(echo "$PORTS" | cut -d, -f3)
for p in "$PROXY_PORT" "$BATON_PORT" "$BROKER_PORT"; do
  if [ -z "$p" ] || [ "$p" -lt 1024 ] || [ "$p" -gt 65535 ]; then echo "port $p is not in 1024-65535" >&2; exit 2; fi
done
if [ -z "$SERVICE_HOME" ]; then
  SERVICE_HOME=$(getent passwd "$SERVICE_USER" 2>/dev/null | cut -d: -f6 || true)
  [ -n "$SERVICE_HOME" ] || SERVICE_HOME=/home/$SERVICE_USER
fi
if [ -z "$NODE_DIR" ]; then
  NODE_BIN=$(command -v node || true)
  NODE_DIR=$(dirname "$(dirname "${NODE_BIN:-/usr/bin/node}")")
fi
if [ "$APPLY" = 1 ] && [ "$(id -u)" != 0 ]; then
  echo "--apply needs root (sudo); nothing was changed" >&2
  exit 1
fi

# The service user's home, every --hide path: the unit keeps them out of the hands world's view.
INACCESSIBLE="$SERVICE_HOME$HIDE"

rule_file() {
  cat <<EOF
# daemon: the worker principal's egress. Loaded by dsh-hands-firewall.service, which
# replaces only this table. The uid may reach TCP on loopback at the proxy, baton and broker ports.
# Everything else is refused, the resolver included: workers resolve names through the proxy. A worker's
# own dev server may answer on loopback (the browser connects to it), but the uid opens nothing itself.
table inet dsh_hands
delete table inet dsh_hands
table inet dsh_hands {
  chain output {
    type filter hook output priority filter; policy accept;
    meta skuid "$ACCOUNT" oifname "lo" ip daddr 127.0.0.1 tcp dport { $PROXY_PORT, $BATON_PORT, $BROKER_PORT } accept
    meta skuid "$ACCOUNT" oifname "lo" ct direction reply accept
    meta skuid "$ACCOUNT" reject
  }
}
EOF
}

firewall_unit() {
  cat <<EOF
[Unit]
Description=daemon: load the dsh-hands egress table
Before=dsh-hands-audit.service
After=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f $RULE

[Install]
WantedBy=multi-user.target
EOF
}

audit_script() {
  cat <<EOF
#!/bin/sh
# daemon: the firewall half of the boot audit. Reading the rule set needs root, so it
# is a unit dependency: when this fails, systemd does not start dsh-hands.service.
set -eu
want_table=\$(sed -n 1p $ETC/firewall.sha256)
want_rule=\$(sed -n 2p $ETC/firewall.sha256)
listing=\$(/usr/sbin/nft list table inet dsh_hands) || { echo "dsh-hands: the egress table is not loaded" >&2; exit 1; }
have_table=\$(printf '%s\n' "\$listing" | sha256sum | cut -d' ' -f1)
have_rule=\$(sha256sum $RULE | cut -d' ' -f1)
[ "\$have_table" = "\$want_table" ] || { echo "dsh-hands: the loaded egress table differs from the install" >&2; exit 1; }
[ "\$have_rule" = "\$want_rule" ] || { echo "dsh-hands: $RULE changed since the install" >&2; exit 1; }
echo "dsh-hands: egress table as installed"
EOF
}

audit_unit() {
  cat <<EOF
[Unit]
Description=daemon: the dsh-hands firewall audit
Requires=dsh-hands-firewall.service
After=dsh-hands-firewall.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$LIB/audit-firewall.sh

[Install]
WantedBy=multi-user.target
EOF
}

hands_unit() {
  hidden=
  for p in $INACCESSIBLE; do hidden="$hidden -$p"; done
  cat <<EOF
[Unit]
Description=daemon: the hands daemon as the worker principal
Requires=dsh-hands-audit.service
After=dsh-hands-audit.service

[Service]
Type=simple
User=$ACCOUNT
Group=$ACCOUNT
UMask=0007
WorkingDirectory=$RUNTIME/deepseek-harness
ExecStart=$NODE_DIR/bin/node $RUNTIME/daemon/hands-daemon/src/main.ts --harness $RUNTIME/deepseek-harness --root $DATA
Environment=PATH=$NODE_DIR/bin:/usr/local/bin:/usr/bin:/bin
Environment=DAEMON_HANDS_ROOT=$DATA
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$DATA
PrivateTmp=yes
ProtectProc=invisible
CapabilityBoundingSet=
AmbientCapabilities=
InaccessiblePaths=${hidden# }
MemoryMax=$MEMORY
TasksMax=$TASKS
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
}

sha() { sha256sum | cut -d' ' -f1; }

baseline() {
  list=
  for p in $INACCESSIBLE; do list="$list${list:+, }\"$p\""; done
  cat <<EOF
{"unitHash": "$(hands_unit | sha)", "ruleHash": "$(rule_file | sha)", "inaccessible": [$list], "ports": {"proxy": $PROXY_PORT, "baton": $BATON_PORT, "broker": $BROKER_PORT}}
EOF
}

show() {
  echo "----- $1"
  "$2"
}

step() {
  if [ "$APPLY" = 1 ]; then
    echo "+ $*"
    "$@"
  else
    echo "would run: $*"
  fi
}

write() {
  # write MODE PATH GENERATOR
  if [ "$APPLY" = 1 ]; then
    mkdir -p "$(dirname "$2")"
    "$3" > "$2"
    chmod "$1" "$2"
    chown root:root "$2"
    echo "+ wrote $2 ($1)"
  else
    show "would write $2 ($1)" "$3"
  fi
}

[ "$APPLY" = 1 ] && echo "Applying the Linux worker principal install." || echo "Dry run: nothing is changed. Re-run with --apply as root after the owner's yes."
echo "service user: $SERVICE_USER (home $SERVICE_HOME); runtime $RUNTIME; node $NODE_DIR"
echo "ports: proxy $PROXY_PORT, baton $BATON_PORT, broker $BROKER_PORT; hidden from workers: $INACCESSIBLE"

if [ "$APPLY" = 1 ]; then
  for tool in setfacl nft systemctl; do
    command -v "$tool" >/dev/null 2>&1 || { echo "install-hands.sh: $tool is missing (Debian/Ubuntu: apt-get install acl nftables); nothing was changed" >&2; exit 1; }
  done
fi

echo "== 1. account"
if id "$ACCOUNT" >/dev/null 2>&1; then
  echo "$ACCOUNT exists: kept, its groups reset to its own"
else
  step useradd --system --user-group --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin "$ACCOUNT"
fi
step passwd -l "$ACCOUNT"
step usermod -G "" "$ACCOUNT"

echo "== 2. $DATA"
step mkdir -p "$DATA/homes" "$DATA/sessions" "$DATA/daemon/logs" "$DATA/tickets" "$DATA/profiles" "$DATA/library" "$DATA/corepack"
step chown "root:$ACCOUNT" "$DATA"
step chmod 0750 "$DATA"
step setfacl -m "u:$SERVICE_USER:rx" "$DATA"
for d in homes sessions daemon daemon/logs; do
  step chown "$ACCOUNT:$ACCOUNT" "$DATA/$d"
  step chmod 0700 "$DATA/$d"
  step setfacl -m "u:$SERVICE_USER:rx" -m "d:u:$SERVICE_USER:rX" "$DATA/$d"
done
# The hands socket is created in daemon/: the service user connects to it, which needs write on it.
step setfacl -m "d:u:$SERVICE_USER:rw" "$DATA/daemon"
step chown "$SERVICE_USER:$ACCOUNT" "$DATA/tickets"
step chmod 2770 "$DATA/tickets"
step setfacl -m "d:u:$SERVICE_USER:rwX" -m "d:u:$ACCOUNT:rwX" -m "d:g:$ACCOUNT:rwX" "$DATA/tickets"
# Corepack's cache: a worker home is fresh per Ticket and may not download, so pnpm and yarn run only
# from this copy (hands-daemon children.ts sets COREPACK_HOME to it).
COREPACK_SOURCE=${COREPACK_HOME:-$SERVICE_HOME/.cache/node/corepack}
if [ -d "$COREPACK_SOURCE" ]; then step cp -a "$COREPACK_SOURCE/." "$DATA/corepack/"; fi
for d in profiles library corepack; do
  step chown "$SERVICE_USER:$SERVICE_USER" "$DATA/$d"
  step chmod 0750 "$DATA/$d"
  step setfacl -R -m "u:$ACCOUNT:rX" -m "d:u:$ACCOUNT:rX" "$DATA/$d"
done

echo "== 3. secrets"
step chmod 0700 "$SERVICE_HOME"
for f in "$SERVICE_HOME/.dsh/.credentials.yaml" "$SERVICE_HOME/.daemon/os/os.db"; do
  if [ -e "$f" ] || [ "$APPLY" = 0 ]; then step chmod 0600 "$f"; fi
done
for p in "$SERVICE_HOME" "$SERVICE_HOME/.dsh" "$SERVICE_HOME/.daemon" "$SERVICE_HOME/.codex"; do
  if [ -e "$p" ] || [ "$APPLY" = 0 ]; then step setfacl -R -x "u:$ACCOUNT" -x "g:$ACCOUNT" "$p" 2>/dev/null || true; fi
done

echo "== 4. runtime"
step chmod -R go-w "$RUNTIME" "$NODE_DIR"

echo "== 5. egress"
write 0644 "$RULE" rule_file
write 0644 "$UNITS/dsh-hands-firewall.service" firewall_unit

echo "== 6. units"
write 0755 "$LIB/audit-firewall.sh" audit_script
write 0644 "$UNITS/dsh-hands-audit.service" audit_unit
write 0644 "$UNITS/dsh-hands.service" hands_unit

echo "== 7. baseline"
write 0644 "$ETC/baseline.json" baseline
step systemctl daemon-reload
step systemctl enable --now dsh-hands-firewall.service
if [ "$APPLY" = 1 ]; then
  { /usr/sbin/nft list table inet dsh_hands | sha; sha256sum "$RULE" | cut -d' ' -f1; } > "$ETC/firewall.sha256"
  chmod 0600 "$ETC/firewall.sha256"
  echo "+ recorded the loaded table in $ETC/firewall.sha256"
else
  echo "would record the loaded table's hash and the rule file's hash in $ETC/firewall.sha256 (0600)"
fi
step systemctl enable --now dsh-hands-audit.service dsh-hands.service

cat <<EOF
== then, as $SERVICE_USER
- install.yaml: brain.ports: { proxy: $PROXY_PORT, baton: $BATON_PORT, broker: $BROKER_PORT }
- the daemon's own units: Environment=DAEMON_HANDS_ROOT=$DATA, then restart them
- the hands profile under $DATA: DAEMON_HANDS_ROOT=$DATA node packages/bundle/src/install-cli.ts --harness <dsh runtime>
- supervisor.yaml: hands: null (dsh-hands.service runs the hands daemon now)
- a site folder for workers: setfacl -R -m u:$ACCOUNT:rwX -m d:u:$ACCOUNT:rwX <folder>, and a drop-in
  $UNITS/dsh-hands.service.d/<name>.conf with [Service] ReadWritePaths=<folder>
EOF
[ "$APPLY" = 1 ] && echo "done" || echo "nothing was changed"
