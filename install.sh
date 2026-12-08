#!/usr/bin/env bash
# claude-fleet worker installer.
#
#   curl -fsSL https://raw.githubusercontent.com/uiyunkim-git/claude-fleet/main/install.sh \
#     | sudo bash -s -- --server http://100.x.y.z:7800 --token fe_xxx [--ts-authkey tskey-auth-xxx]
#
# No sudo, only Docker access (docker group)? Pipe into plain "bash -s --" instead: it installs
# into ~/claude-fleet and skips what needs root (installing Docker or the NVIDIA toolkit).
#
# Installs Docker (if missing) and the NVIDIA Container Toolkit (if a GPU is present),
# joins the Tailscale tailnet (sidecar container, unless the host is already on it),
# and starts the claude-fleet agent container, which enrolls with the control plane.
set -euo pipefail

REPO="${FLEET_REPO:-uiyunkim-git/claude-fleet}"
BRANCH="${FLEET_BRANCH:-main}"
IMAGE="${FLEET_IMAGE:-ghcr.io/uiyunkim-git/claude-fleet-agent:latest}"
TS_IMAGE="tailscale/tailscale:stable"

SERVER="" TOKEN="" TS_KEY="" NAME="" WORKSPACE="" GPU="auto" NET="auto" BASE="" BUILD=0 YES=1 HOST_DOCKER=1

c_b=$'\033[1m' c_d=$'\033[2m' c_g=$'\033[32m' c_y=$'\033[33m' c_r=$'\033[31m' c_0=$'\033[0m'
[ -t 1 ] || { c_b=; c_d=; c_g=; c_y=; c_r=; c_0=; }
say()  { printf '%s==>%s %s\n' "$c_b" "$c_0" "$*"; }
ok()   { printf '%s ✓%s %s\n' "$c_g" "$c_0" "$*"; }
warn() { printf '%s !%s %s\n' "$c_y" "$c_0" "$*" >&2; }
die()  { printf '%s ✗ %s%s\n' "$c_r" "$*" "$c_0" >&2; exit 1; }

usage() {
  cat <<EOF
claude-fleet worker installer

Required:
  --server URL         control plane URL reachable over Tailscale (e.g. http://100.64.0.1:7800)
  --token TOKEN        enrollment token from the web UI ("Add worker")
Optional:
  --ts-authkey KEY     Tailscale auth key (needed unless this host is already on the tailnet)
  --name NAME          node name (default: hostname)
  --workspace DIR      host folder mounted as /workspace (default: <install dir>/workspace)
  --no-gpu             don't attach GPUs
  --network MODE       auto | host | sidecar  (default auto: host if this machine is on the tailnet)
  --dir DIR            install dir (default /opt/claude-fleet, Unraid: /mnt/user/appdata/claude-fleet-worker,
                       without root: ~/claude-fleet)
  --image IMAGE        agent image (default $IMAGE)
  --build              build the agent image from source instead of pulling it
  --no-host-docker     don't give sessions the host's Docker daemon

Without root (no sudo) it works if this user can use Docker (docker group): Docker,
Compose and, for GPUs, the NVIDIA Container Toolkit must already be installed.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --server) SERVER="${2%/}"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --ts-authkey) TS_KEY="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --workspace) WORKSPACE="$2"; shift 2 ;;
    --no-gpu) GPU="none"; shift ;;
    --network) NET="$2"; shift 2 ;;
    --dir) BASE="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --build) BUILD=1; shift ;;
    --no-host-docker) HOST_DOCKER=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[ "$(uname -s)" = Linux ] || die "workers must run Linux"
ROOT=0; [ "$(id -u)" = 0 ] && ROOT=1
if [ "$ROOT" = 0 ]; then
  command -v docker >/dev/null || die "Docker is not installed. Install it as root, or run this with sudo"
  docker info >/dev/null 2>&1 || die "this user can't use Docker. Add it to the docker group (then log in again), or run this with sudo"
fi
[ -n "$SERVER" ] || { usage; die "--server is required"; }
[ -n "$TOKEN" ] || { usage; die "--token is required"; }
command -v curl >/dev/null || die "curl is required"

IS_UNRAID=0; [ -f /etc/unraid-version ] && IS_UNRAID=1
if [ -z "$BASE" ]; then
  if [ "$ROOT" = 0 ]; then BASE="$HOME/claude-fleet"
  elif [ "$IS_UNRAID" = 1 ]; then BASE=/mnt/user/appdata/claude-fleet-worker; else BASE=/opt/claude-fleet; fi
fi
WORKSPACE="${WORKSPACE:-$BASE/workspace}"
# Unraid's ~/.docker lives on the read-only flash drive; buildx needs a writable one.
if [ "$IS_UNRAID" = 1 ] && [ -z "${DOCKER_CONFIG:-}" ]; then
  export DOCKER_CONFIG="$BASE/.docker"; mkdir -p "$DOCKER_CONFIG"
fi
HOSTNAME_S="$(hostname -s 2>/dev/null || hostname)"
NAME="${NAME:-$HOSTNAME_S}"
NAME="$(printf '%s' "$NAME" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9-]/-/g; s/^-*//; s/-*$//' | cut -c1-40)"
[ -n "$NAME" ] || NAME=worker

printf '\n%sclaude-fleet worker%s  node=%s  server=%s\n\n' "$c_b" "$c_0" "$NAME" "$SERVER"

# ---------------------------------------------------------------- docker
pkg_install() {
  if command -v apt-get >/dev/null; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@"
  elif command -v dnf >/dev/null; then dnf install -y -q "$@"
  elif command -v yum >/dev/null; then yum install -y -q "$@"
  elif command -v zypper >/dev/null; then zypper -n install "$@"
  else return 1; fi
}

if ! command -v docker >/dev/null; then
  [ "$IS_UNRAID" = 1 ] && die "enable Docker in the Unraid WebGUI first"
  say "Installing Docker (get.docker.com)"
  curl -fsSL https://get.docker.com | sh >/dev/null
  systemctl enable --now docker >/dev/null 2>&1 || service docker start || true
fi
docker info >/dev/null 2>&1 || die "Docker is installed but not running"
if docker compose version >/dev/null 2>&1; then COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null; then COMPOSE=(docker-compose)
else
  say "Installing the Docker Compose plugin"
  if [ "$ROOT" = 0 ]; then
    mkdir -p "$HOME/.docker/cli-plugins"
    curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)" -o "$HOME/.docker/cli-plugins/docker-compose"
    chmod +x "$HOME/.docker/cli-plugins/docker-compose"
  else pkg_install docker-compose-plugin >/dev/null 2>&1 || {
    mkdir -p /usr/local/lib/docker/cli-plugins
    curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)" -o /usr/local/lib/docker/cli-plugins/docker-compose
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  }; fi
  COMPOSE=(docker compose)
fi
ok "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null)"

# ---------------------------------------------------------------- GPU
GPU_MODE=none
if [ "$GPU" != none ] && command -v nvidia-smi >/dev/null && nvidia-smi -L >/dev/null 2>&1; then
  GPU_COUNT=$(nvidia-smi -L | wc -l)
  if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"nvidia"'; then
    GPU_MODE=runtime
  elif [ "$ROOT" = 0 ]; then
    warn "the NVIDIA Container Toolkit isn't set up for Docker, and installing it needs root"
  else
    say "Installing the NVIDIA Container Toolkit"
    if command -v apt-get >/dev/null; then
      curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | gpg --dearmor --yes -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
      curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
        | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' > /etc/apt/sources.list.d/nvidia-container-toolkit.list
      pkg_install nvidia-container-toolkit >/dev/null
    elif command -v dnf >/dev/null || command -v yum >/dev/null; then
      curl -fsSL https://nvidia.github.io/libnvidia-container/stable/rpm/nvidia-container-toolkit.repo > /etc/yum.repos.d/nvidia-container-toolkit.repo
      pkg_install nvidia-container-toolkit >/dev/null
    else
      warn "unsupported package manager; install nvidia-container-toolkit manually"
    fi
    if command -v nvidia-ctk >/dev/null; then
      nvidia-ctk runtime configure --runtime=docker >/dev/null
      systemctl restart docker 2>/dev/null || service docker restart
      sleep 3
      GPU_MODE=runtime
    fi
  fi
  if [ "$GPU_MODE" = runtime ]; then ok "GPUs: $GPU_COUNT via NVIDIA runtime"; else warn "GPUs found but the container runtime is not available; continuing without GPUs"; fi
else
  [ "$GPU" = none ] && ok "GPUs: disabled" || ok "GPUs: none detected"
fi

# ---------------------------------------------------------------- network
host_on_tailnet() {
  command -v tailscale >/dev/null && tailscale status >/dev/null 2>&1
}
server_reachable() { curl -fsS -m 5 "$SERVER/healthz" >/dev/null 2>&1; }

if [ "$NET" = auto ]; then
  if host_on_tailnet && server_reachable; then NET=host; else NET=sidecar; fi
fi
if [ "$NET" = sidecar ]; then
  # (without root, an existing state dir is owned by the Tailscale container and unreadable: treat it as joined)
  [ -n "$TS_KEY" ] || [ -f "$BASE/tailscale/tailscaled.state" ] || { [ -d "$BASE/tailscale" ] && ! [ -r "$BASE/tailscale" ]; } || die "this host is not on the tailnet; pass --ts-authkey"
  [ -c /dev/net/tun ] || { modprobe tun 2>/dev/null || true; }
  [ -c /dev/net/tun ] || die "/dev/net/tun is missing; the Tailscale sidecar needs it"
  ok "Network: Tailscale sidecar container (fleet-$NAME)"
else
  ok "Network: host network (already on the tailnet)"
fi

# ---------------------------------------------------------------- files
mkdir -p "$BASE/agent" "$BASE/home" "$BASE/tailscale" "$WORKSPACE"
if [ -n "$(ls -A "$WORKSPACE" 2>/dev/null)" ]; then
  PUID=$(stat -c %u "$WORKSPACE"); PGID=$(stat -c %g "$WORKSPACE")
elif [ "$ROOT" = 0 ]; then
  PUID=$(id -u); PGID=$(id -g)
elif [ -n "${SUDO_UID:-}" ] && [ "${SUDO_UID}" != 0 ]; then
  PUID=$SUDO_UID; PGID=${SUDO_GID:-$SUDO_UID}
elif [ "$IS_UNRAID" = 1 ]; then
  PUID=99; PGID=100
else
  PUID=1000; PGID=1000
fi
[ "$PUID" = 0 ] && { PUID=1000; PGID=1000; }
[ "$ROOT" = 1 ] && chown "$PUID:$PGID" "$WORKSPACE"
chmod 700 "$BASE/agent"
rm -f "$BASE/agent/revoked.json"   # re-installing re-joins a node that was removed in the UI

HOST_OS="$( (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || uname -sr)"
[ "$IS_UNRAID" = 1 ] && HOST_OS="Unraid $(sed -n 's/version="\(.*\)"/\1/p' /etc/unraid-version)"

env_q() { printf '%s' "$1" | sed "s/'/'\\\\''/g"; }
umask 077
cat > "$BASE/.env" <<EOF
FLEET_IMAGE='$(env_q "$IMAGE")'
FLEET_SERVER='$(env_q "$SERVER")'
FLEET_ENROLL_TOKEN='$(env_q "$TOKEN")'
FLEET_NODE_NAME='$(env_q "$NAME")'
FLEET_HOST_HOSTNAME='$(env_q "$HOSTNAME_S")'
FLEET_HOST_OS='$(env_q "$HOST_OS")'
FLEET_WORKSPACE_DIR='$(env_q "$WORKSPACE")'
FLEET_NETWORK_MODE=$NET
PUID=$PUID
PGID=$PGID
TS_AUTHKEY='$(env_q "$TS_KEY")'
TS_HOSTNAME='fleet-$NAME'
EOF
umask 022

{
  echo "# generated by claude-fleet install.sh — re-run the installer to change it"
  echo "# local additions (extra mounts, env) go in docker-compose.override.yml, which is kept across reinstalls"
  echo "name: claude-fleet"
  echo "services:"
  if [ "$NET" = sidecar ]; then
    cat <<EOF
  tailscale:
    image: $TS_IMAGE
    container_name: claude-fleet-tailscale
    hostname: \${TS_HOSTNAME}
    environment:
      TS_AUTHKEY: \${TS_AUTHKEY}
      TS_AUTH_ONCE: "true"
      TS_STATE_DIR: /var/lib/tailscale
      TS_USERSPACE: "false"
      TS_ACCEPT_DNS: "false"
    volumes:
      - ./tailscale:/var/lib/tailscale
    devices:
      - /dev/net/tun:/dev/net/tun
    cap_add: [NET_ADMIN, NET_RAW, SYS_MODULE]
    healthcheck:
      test: ["CMD", "tailscale", "status"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 20s
    restart: unless-stopped
EOF
  fi
  cat <<EOF
  agent:
    image: \${FLEET_IMAGE}
    container_name: claude-fleet-agent
EOF
  if [ "$NET" = sidecar ]; then
    cat <<EOF
    network_mode: service:tailscale
    depends_on:
      tailscale:
        condition: service_healthy
EOF
  else
    echo "    network_mode: host"
  fi
  [ "$GPU_MODE" = runtime ] && echo "    runtime: nvidia"
  cat <<EOF
    environment:
      FLEET_SERVER: \${FLEET_SERVER}
      FLEET_ENROLL_TOKEN: \${FLEET_ENROLL_TOKEN}
      FLEET_NODE_NAME: \${FLEET_NODE_NAME}
      FLEET_HOST_HOSTNAME: \${FLEET_HOST_HOSTNAME}
      FLEET_HOST_OS: \${FLEET_HOST_OS}
      FLEET_HOST_WORKSPACE: \${FLEET_WORKSPACE_DIR}
      FLEET_NETWORK_MODE: \${FLEET_NETWORK_MODE}
      FLEET_INSTALL_DIR: "$BASE"
      FLEET_IMAGE: \${FLEET_IMAGE}
      PUID: \${PUID}
      PGID: \${PGID}
      NVIDIA_VISIBLE_DEVICES: "$( [ "$GPU_MODE" = runtime ] && echo all || echo void )"
      NVIDIA_DRIVER_CAPABILITIES: all
    volumes:
      - \${FLEET_WORKSPACE_DIR}:/workspace
      - ./home:/home/dev
      - ./agent:/etc/fleet/agent
$(if [ "$HOST_DOCKER" = 1 ]; then
  # Host Docker for sessions. The workspace and the install dir are also mounted
  # at their host paths, so bind mounts and "docker compose" resolve on the host.
  echo "      - /var/run/docker.sock:/var/run/docker.sock"
  [ "$WORKSPACE" != /workspace ] && echo "      - $WORKSPACE:$WORKSPACE"
  echo "      - $BASE:$BASE"
fi)
    shm_size: 16gb
    ulimits:
      memlock: -1
      stack: 67108864
      nofile: { soft: 65536, hard: 65536 }
    init: true
    restart: unless-stopped
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "3" }
EOF
} > "$BASE/docker-compose.yml"
ok "Config written to $BASE"

# ---------------------------------------------------------------- image
cd "$BASE"
if [ "$BUILD" = 0 ]; then
  say "Pulling $IMAGE (first pull is a few GB)"
  if ! docker pull "$IMAGE"; then
    if docker image inspect "$IMAGE" >/dev/null 2>&1; then warn "pull failed; using the local copy of $IMAGE"
    else warn "pull failed; building from source instead"; BUILD=1; fi
  fi
fi
if [ "$BUILD" = 1 ]; then
  say "Building the agent image from github.com/$REPO@$BRANCH"
  src=$(mktemp -d)
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH" | tar -xz -C "$src" --strip-components=1
  docker build -t "$IMAGE" "$src/agent"
  rm -rf "$src"
fi

# ---------------------------------------------------------------- helper CLI
HELPER=/usr/local/bin/fleet-worker
# Some hosts have no /usr/local/bin (or a read-only /usr); the helper is a convenience, never fatal.
if [ "$ROOT" = 0 ]; then mkdir -p "$HOME/.local/bin" && HELPER="$HOME/.local/bin/fleet-worker"
elif ! mkdir -p /usr/local/bin 2>/dev/null || ! [ -w /usr/local/bin ]; then HELPER="$BASE/fleet-worker"; fi
cat > "$HELPER" <<EOF
#!/usr/bin/env bash
# claude-fleet worker helper (installed by install.sh)
set -e
cd "$BASE"
C="${COMPOSE[*]}"
case "\${1:-status}" in
  status)  \$C ps; echo; docker logs --tail 15 claude-fleet-agent 2>&1 ;;
  logs)    docker logs -f --tail 200 claude-fleet-agent ;;
  restart) \$C restart ;;
  update)  \$C pull && \$C up -d && docker image prune -f >/dev/null ;;
  stop)    \$C stop ;;
  start)   \$C up -d ;;
  shell)   docker exec -it -u dev -w /workspace claude-fleet-agent bash -l ;;
  uninstall)
    \$C down
    # Some of these are owned by root inside the containers; remove them through Docker if we can't.
    [ "\${2:-}" = --purge ] && { rm -rf "$BASE/agent" "$BASE/home" "$BASE/tailscale" 2>/dev/null || docker run --rm -v "$BASE:/b" --entrypoint rm "$IMAGE" -rf /b/agent /b/home /b/tailscale; rm -f "$BASE/.env" "$BASE/docker-compose.yml"; }
    rm -f "$HELPER"
    echo "removed containers$( [ "\${2:-}" = --purge ] && echo ' and config'). Workspace kept at $WORKSPACE" ;;
  *) echo "usage: fleet-worker {status|logs|restart|update|stop|start|shell|uninstall [--purge]}" ;;
esac
EOF
chmod +x "$HELPER" 2>/dev/null || true
if [ "$ROOT" = 0 ]; then case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) warn "helper installed at $HELPER (~/.local/bin is not on PATH yet)" ;; esac
elif [ "$HELPER" != /usr/local/bin/fleet-worker ]; then warn "helper installed at $HELPER (no writable /usr/local/bin)"; fi

# ---------------------------------------------------------------- start
say "Starting containers"
"${COMPOSE[@]}" up -d --remove-orphans

say "Waiting for the agent to connect"
for i in $(seq 1 60); do
  if docker logs claude-fleet-agent 2>&1 | grep -q "connected to"; then
    echo
    ok "${c_b}$NAME is connected.${c_0}"
    echo
    echo "  Open the control plane, pick this node and click \"Sign in to Claude\"."
    echo "  Workspace:  $WORKSPACE  (mounted as /workspace)"
    echo "  Manage:     $HELPER status | logs | update | shell | uninstall"
    echo
    exit 0
  fi
  if docker logs claude-fleet-agent 2>&1 | grep -q "enrollment failed"; then
    docker logs --tail 5 claude-fleet-agent 2>&1
    die "enrollment was rejected; create a fresh token in the web UI"
  fi
  sleep 2
done
warn "the agent hasn't connected yet; recent logs:"
docker logs --tail 20 claude-fleet-agent 2>&1 || true
[ "$NET" = sidecar ] && { echo; docker logs --tail 10 claude-fleet-tailscale 2>&1 || true; }
echo
echo "It keeps retrying in the background. Check with: $HELPER logs"
exit 1
