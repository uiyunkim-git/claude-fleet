# claude-fleet worker image: a full dev environment where Claude Code sessions run
# with bypassed permissions. GPUs come in through the NVIDIA container runtime.
FROM node:22-bookworm-slim AS node

FROM ubuntu:24.04
ARG DEBIAN_FRONTEND=noninteractive
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=Etc/UTC

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl wget gnupg git git-lfs openssh-client sudo tmux gosu jq less vim nano \
      htop nvtop procps psmisc lsof iproute2 iputils-ping dnsutils netcat-openbsd \
      build-essential pkg-config cmake python3 python3-pip python3-venv python3-dev \
      unzip zip xz-utils zstd bzip2 rsync tzdata ripgrep fd-find tree file bash-completion man-db sqlite3 \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" > /etc/apt/sources.list.d/docker.list \
 && apt-get update && apt-get install -y --no-install-recommends gh docker-ce-cli docker-compose-plugin docker-buildx-plugin \
 && ln -sf /usr/bin/fdfind /usr/local/bin/fd \
 && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh \
 && npm install -g @anthropic-ai/claude-code@latest \
 && npm cache clean --force

# The dev user that every session runs as (uid/gid are remapped at start to match the host).
RUN userdel -r ubuntu 2>/dev/null || true \
 && useradd -m -s /bin/bash -u 1000 dev \
 && echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev && chmod 440 /etc/sudoers.d/dev

WORKDIR /opt/fleet/agent
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY src ./src
# fleet jobs: the runner, and what `fleet job pack` adds to every job image (the entry wrapper,
# the fleetlog SDK and a static age for the job's private inputs).
RUN arch=$(dpkg --print-architecture) && mkdir -p /opt/fleet/sdk/bin \
 && curl -fsSL "https://github.com/FiloSottile/age/releases/download/v1.2.1/age-v1.2.1-linux-${arch}.tar.gz" \
    | tar -xz -C /opt/fleet/sdk/bin --strip-components=1 age/age age/age-keygen \
 && ln -sf /opt/fleet/sdk/bin/age /opt/fleet/sdk/bin/age-keygen /usr/local/bin/
COPY sdk/ /opt/fleet/sdk/
COPY bin/fleet bin/fleet-session bin/fleet-runner /usr/local/bin/
COPY rootfs/tmux.conf /etc/fleet/tmux.conf
COPY rootfs/entrypoint.sh /usr/local/bin/fleet-entrypoint
RUN chmod +x /usr/local/bin/fleet /usr/local/bin/fleet-session /usr/local/bin/fleet-runner /usr/local/bin/fleet-entrypoint

ARG FLEET_BUILD_SHA=
ENV FLEET_BUILD_SHA=${FLEET_BUILD_SHA}
ENV HOME=/home/dev \
    FLEET_WORKSPACE=/workspace \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=all \
    DISABLE_AUTOUPDATER=1 \
    EDITOR=vim

LABEL org.opencontainers.image.source="https://github.com/uiyunkim-git/claude-fleet" \
      org.opencontainers.image.description="claude-fleet worker agent" \
      org.opencontainers.image.licenses="MIT"

VOLUME ["/home/dev", "/workspace"]
ENTRYPOINT ["/usr/local/bin/fleet-entrypoint"]
