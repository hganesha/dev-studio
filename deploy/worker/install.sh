#!/usr/bin/env bash
# Install from an immutable Studio checkout with production dependencies already installed.
set -euo pipefail
umask 077
if [[ $# -lt 4 || $# -gt 5 ]]; then
  echo "Usage: install.sh https://controller.example.org runner-id pool-id /path/to/private-token [studio-root]" >&2
  exit 2
fi
origin=$1
runner=$2
pool=$3
credential=$4
root=$(realpath "${5:-$(dirname "$0")/../..}")
node_bin=$(command -v node)
[[ "$origin" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || { echo "Expected an HTTPS origin" >&2; exit 2; }
[[ "$runner" =~ ^[a-zA-Z0-9_.-]{1,128}$ && "$pool" =~ ^[a-zA-Z0-9_.-]{1,128}$ && "$pool" != local ]] || { echo "Invalid runner or pool ID" >&2; exit 2; }
[[ "$root" =~ ^/[a-zA-Z0-9_./-]+$ && "$node_bin" =~ ^/[a-zA-Z0-9_./-]+$ ]] || { echo "Unexpected character in service path" >&2; exit 2; }
[[ -f "$root/apps/runner-daemon/src/daemon.ts" && -f "$root/node_modules/tsx/package.json" ]] || { echo "Install Studio dependencies first" >&2; exit 2; }
[[ "$EUID" -eq 0 && "$(uname -s)" == Linux ]] || { echo "Run as root on the Linux worker" >&2; exit 2; }
"$node_bin" -e 'if (Number(process.versions.node.split(".")[0]) < 20) process.exit(1)'
[[ -f "$credential" && ! -L "$credential" && "$(stat -c %a "$credential")" =~ ^[46]00$ ]] || { echo "Expected a private regular token file" >&2; exit 2; }
[[ "$(docker info --format '{{.OSType}}')" == linux ]] || { echo "A Linux Docker engine is required" >&2; exit 2; }
getent group docker >/dev/null
if ! id devstudio-runner >/dev/null 2>&1; then
  useradd --system --create-home --home-dir /var/lib/devstudio-runner --user-group --shell /usr/sbin/nologin devstudio-runner
fi
install -d -m 0711 -o root -g root /etc/devstudio
install -m 0600 -o devstudio-runner -g devstudio-runner "$credential" /etc/devstudio/runner.token.new
mv -f /etc/devstudio/runner.token.new /etc/devstudio/runner.token
unit=/etc/systemd/system/devstudio-runner.service
cat >"$unit" <<UNIT
[Unit]
Description=Dev Studio outbound Docker runner
After=network-online.target docker.service
Requires=docker.service
Wants=network-online.target

[Service]
User=devstudio-runner
Group=devstudio-runner
SupplementaryGroups=docker
WorkingDirectory=$root
StateDirectory=devstudio-runner
Environment=DEVSTUDIO_DATA=/var/lib/devstudio-runner
ExecStart=$node_bin --import tsx apps/runner-daemon/src/daemon.ts --api $origin/api --id $runner --pool $pool --jobs --runtime docker --token-file /etc/devstudio/runner.token
Restart=always
RestartSec=10
TimeoutStopSec=60
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 "$unit"
systemctl daemon-reload
systemctl enable devstudio-runner
systemctl restart devstudio-runner
systemctl is-active --quiet devstudio-runner
