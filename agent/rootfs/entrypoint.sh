#!/usr/bin/env bash
# claude-fleet agent container entrypoint: align the dev user with the host
# workspace owner, fix ownership of persistent mounts, then run the agent as dev.
set -euo pipefail
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

if [ "$(id -g dev)" != "$PGID" ]; then
  if getent group "$PGID" >/dev/null; then usermod -g "$PGID" dev; else groupmod -o -g "$PGID" dev; fi
fi
if [ "$(id -u dev)" != "$PUID" ]; then usermod -o -u "$PUID" dev; fi

mkdir -p /home/dev /etc/fleet/agent /etc/claude-code /workspace
# Fix ownership only when it is wrong, so large homes don't get re-chowned on every start.
if [ "$(stat -c %u /home/dev)" != "$PUID" ] || [ ! -f /home/dev/.fleet-owner ] || [ "$(cat /home/dev/.fleet-owner)" != "$PUID:$PGID" ]; then
  chown -R "$PUID:$PGID" /home/dev
  echo "$PUID:$PGID" > /home/dev/.fleet-owner
fi
chown -R "$PUID:$PGID" /etc/fleet/agent /etc/claude-code
[ "$(stat -c %u /workspace)" = "$PUID" ] || chown "$PUID:$PGID" /workspace || true

# First start with an empty home: give dev a sane shell profile.
if [ ! -f /home/dev/.bashrc ]; then
  cp /etc/skel/.bashrc /etc/skel/.profile /home/dev/ 2>/dev/null || true
  cat >> /home/dev/.bashrc <<'RC'
[ -f "$HOME/.fleet/env" ] && . "$HOME/.fleet/env"
export PATH="$HOME/.local/bin:$PATH"
cd /workspace 2>/dev/null || true
RC
  chown "$PUID:$PGID" /home/dev/.bashrc /home/dev/.profile 2>/dev/null || true
fi

# Host Docker: join whatever group owns the mounted socket, so sessions can drive it.
if [ -S /var/run/docker.sock ]; then
  SOCK_GID=$(stat -c %g /var/run/docker.sock)
  if [ "$SOCK_GID" = 0 ]; then
    chmod g+rw /var/run/docker.sock 2>/dev/null || true; usermod -aG root dev
  else
    getent group "$SOCK_GID" >/dev/null || groupadd -g "$SOCK_GID" docker-host
    usermod -aG "$(getent group "$SOCK_GID" | cut -d: -f1)" dev
  fi
fi

# Make the GPU device nodes usable by dev (nvidia runtime creates them root-owned).
for d in /dev/nvidia*; do [ -e "$d" ] && chmod a+rw "$d" 2>/dev/null || true; done

export HOME=/home/dev USER=dev
cd /home/dev
exec gosu dev node /opt/fleet/agent/src/index.js
