#!/usr/bin/env bash
# Mount the claude-fleet drive on a Linux machine that is on the tailnet, now and at every boot.
#
#   curl -fsSL https://<control plane>/drive.sh | sudo bash -s -- \
#     --root 100.x.y.z --password ... --nodes unraid=100.x.y.z,neuron=100.a.b.c [--dir /mnt/fleet]
#
# The drive is one SMB share whose folders are DFS links to each node. Kernels without CIFS DFS
# support (some minimal or appliance kernels) can't follow those links; there the script mounts
# each node's workspace under <dir>/<node> instead (re-run it after adding a node).
set -euo pipefail

ROOT="" PASSWORD="" NODES="" DIR=/mnt/fleet
die() { echo "✗ $*" >&2; exit 1; }
ok() { echo " ✓ $*"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT="$2"; shift 2 ;;
    --password) PASSWORD="$2"; shift 2 ;;
    --nodes) NODES="$2"; shift 2 ;;
    --dir) DIR="${2%/}"; shift 2 ;;
    *) die "unknown option: $1" ;;
  esac
done
[ "$(id -u)" = 0 ] || die "run as root (pipe into: sudo bash -s -- ...)"
[ -n "$ROOT" ] && [ -n "$PASSWORD" ] || die "--root and --password are required (copy the command from Settings → Drive)"
command -v tailscale >/dev/null && ! tailscale status >/dev/null 2>&1 && echo " ! tailscale is installed but not connected; the drive is only reachable on the tailnet"

if ! command -v mount.cifs >/dev/null; then
  echo "==> Installing cifs-utils"
  if command -v apt-get >/dev/null; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cifs-utils keyutils >/dev/null
  elif command -v dnf >/dev/null; then dnf install -y -q cifs-utils keyutils
  elif command -v yum >/dev/null; then yum install -y -q cifs-utils keyutils
  elif command -v pacman >/dev/null; then pacman -Sy --noconfirm cifs-utils keyutils >/dev/null
  elif command -v zypper >/dev/null; then zypper -n install cifs-utils keyutils
  else die "install cifs-utils first"; fi
fi
ok "cifs-utils"

U=${SUDO_UID:-0} G=${SUDO_GID:-0}
CRED=/etc/fleet-drive.cred
umask 077
printf 'username=fleet\npassword=%s\n' "$PASSWORD" > "$CRED"
umask 022
OPTS="credentials=$CRED,vers=3.1.1,uid=$U,gid=$G,file_mode=0664,dir_mode=0775,soft,echo_interval=15,_netdev,nofail,x-systemd.automount,x-systemd.mount-timeout=30"
MARK="# claude-fleet drive"

# Unmount whatever an earlier run set up, then drop its fstab lines.
for m in $(awk -v d="$DIR" '$2 == d || index($2, d "/") == 1 {print $2}' /proc/mounts | sort -r); do umount -l "$m" 2>/dev/null || true; done
command -v systemd-escape >/dev/null && systemctl stop "$(systemd-escape -p --suffix=automount "$DIR")" 2>/dev/null || true
sed -i "/$MARK\$/d" /etc/fstab
mkdir -p "$DIR"

# Try the single DFS mount first.
first=$(printf '%s' "$NODES" | tr ',' '\n' | head -1 | cut -d= -f1)
mode=dfs
if mount -t cifs "//$ROOT/fleet" "$DIR" -o "credentials=$CRED,vers=3.1.1,uid=$U,gid=$G,soft" 2>/dev/null; then
  if [ -n "$first" ] && ! ls "$DIR/$first" >/dev/null 2>&1; then mode=split; fi
  umount -l "$DIR" 2>/dev/null || true
else
  die "could not reach //$ROOT/fleet (is this machine on the tailnet, and the password current?)"
fi

if [ "$mode" = dfs ]; then
  echo "//$ROOT/fleet $DIR cifs $OPTS 0 0 $MARK" >> /etc/fstab
  ok "one mount: $DIR (DFS)"
else
  [ -n "$NODES" ] || die "this kernel can't follow DFS links and no --nodes were given"
  echo " ! this kernel can't follow DFS links; mounting each node separately"
  for pair in $(printf '%s' "$NODES" | tr ',' ' '); do
    n=${pair%%=*} ip=${pair#*=}
    mkdir -p "$DIR/$n"
    echo "//$ip/workspace $DIR/$n cifs $OPTS 0 0 $MARK" >> /etc/fstab
    ok "$DIR/$n"
  done
fi

if command -v systemctl >/dev/null && [ -d /run/systemd/system ]; then
  systemctl daemon-reload
  systemctl restart remote-fs.target 2>/dev/null || true
fi
mount -a -t cifs 2>/dev/null || true
if ls "$DIR"/* >/dev/null 2>&1; then
  ok "mounted. Folders in $DIR: $(ls "$DIR" | tr '\n' ' ')"
  echo "   It reconnects by itself after a reboot. To remove: delete the lines ending in \"$MARK\" from /etc/fstab."
else
  die "mounted, but $DIR looks empty; check 'dmesg | grep -i cifs'"
fi
