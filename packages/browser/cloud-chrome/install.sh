#!/bin/sh
# daemon's cloud Chrome: a plain Google Chrome on this server (neko's image), used by the owner from
# the app anywhere and by agents over DevTools. Run as root; safe to run again.
#
#   sh install.sh <public IPv4>
#
# Afterwards: Caddy serves /chrome/* (127.0.0.1:8090) inside the gated daemon site, and the WebRTC
# port 52100 (TCP and UDP) must be reachable from the internet.
set -eu
IP=${1:?usage: install.sh <public IPv4>}
HERE=$(cd "$(dirname "$0")" && pwd)
CONF=/opt/daemonapp/cloud-chrome
DATA=/var/lib/daemonapp/cloud-chrome
ENV=/etc/daemonapp/cloud-chrome.env
STATE=/var/lib/daemonapp/.daemon/os/browser/cloud-chrome.json
IMAGE=ghcr.io/m1k1o/neko/google-chrome:latest

mkdir -p "$CONF" "$DATA/profile" "$DATA/view" /etc/daemonapp
cp "$HERE/google-chrome.conf" "$HERE/cdp-forward.conf" "$HERE/cdp-forward.py" "$HERE/policies.json" "$HERE/neko.yaml" "$CONF/"
chown -R 1000:1000 "$DATA/profile"
chmod 700 "$DATA/profile"
# The browser service (daemonapp) writes the viewer's pixel ratio here; Chrome only reads it.
chown daemonapp:daemonapp "$DATA/view"
chmod 755 "$DATA/view"

if [ ! -f "$ENV" ]; then
  umask 077
  ADMIN=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)
  USERPW=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)
  cat > "$ENV" <<EOF
NEKO_MEMBER_PROVIDER=multiuser
NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD=$ADMIN
NEKO_MEMBER_MULTIUSER_USER_PASSWORD=$USERPW
EOF
fi
sed -i '/^NEKO_WEBRTC_NAT1TO1=/d' "$ENV"
echo "NEKO_WEBRTC_NAT1TO1=$IP" >> "$ENV"
chmod 600 "$ENV"

# What the browser service reads: where Chrome's DevTools are, and the password the app's panel signs in with.
ADMIN=$(sed -n 's/^NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD=//p' "$ENV")
mkdir -p "$(dirname "$STATE")"
printf '{"cdp":"http://127.0.0.1:9223","path":"/chrome/","api":"http://127.0.0.1:8090/chrome","view":"%s","password":"%s"}\n' "$DATA/view" "$ADMIN" > "$STATE"
chown daemonapp:daemonapp "$STATE"
chmod 600 "$STATE"

cat > /etc/systemd/system/daemonapp-chrome.service <<EOF
[Unit]
Description=daemon cloud Chrome (neko, Google Chrome)
After=docker.service
Requires=docker.service

[Service]
ExecStartPre=-/usr/bin/docker rm -f daemon-chrome
ExecStart=/usr/bin/docker run --rm --name daemon-chrome --shm-size=2g \\
  --env-file $ENV \\
  -e NEKO_SERVER_BIND=:8080 -e NEKO_SERVER_PATH_PREFIX=/chrome -e NEKO_SERVER_PROXY=true \\
  -e NEKO_WEBRTC_TCPMUX=52100 -e NEKO_WEBRTC_UDPMUX=52100 -e NEKO_WEBRTC_ICELITE=1 \\
  -p 127.0.0.1:8090:8080 -p 127.0.0.1:9223:9223 -p 52100:52100/tcp -p 52100:52100/udp \\
  -v $DATA/profile:/home/neko/chrome-profile \\
  -v $CONF/neko.yaml:/etc/neko/neko.yaml:ro \\
  -v $DATA/view:/etc/neko/view:ro \\
  -v $CONF/google-chrome.conf:/etc/neko/supervisord/google-chrome.conf:ro \\
  -v $CONF/cdp-forward.conf:/etc/neko/supervisord/cdp-forward.conf:ro \\
  -v $CONF/cdp-forward.py:/etc/neko/cdp-forward.py:ro \\
  -v $CONF/policies.json:/etc/opt/chrome/policies/managed/policies.json:ro \\
  $IMAGE
ExecStop=/usr/bin/docker stop -t 10 daemon-chrome
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now daemonapp-chrome.service
systemctl restart daemonapp-chrome.service
echo "cloud Chrome: neko on 127.0.0.1:8090 (/chrome/), DevTools on 127.0.0.1:9223, WebRTC on $IP:52100"
