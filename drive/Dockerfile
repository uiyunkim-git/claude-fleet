# claude-fleet drive: shares a worker's /workspace over SMB on the tailnet, and serves
# the fleet-wide "fleet" share whose folders are DFS links to every node's workspace,
# so clients mount one drive but read and write each node directly.
FROM tailscale/tailscale:stable AS ts

FROM debian:bookworm-slim
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends samba cifs-utils jq ca-certificates procps util-linux \
 && rm -rf /var/lib/apt/lists/* /etc/samba/smb.conf
COPY --from=ts /usr/local/bin/tailscaled /usr/local/bin/tailscale /usr/local/bin/
COPY fleet-drive fleet-drive-apply /usr/local/bin/
RUN chmod +x /usr/local/bin/fleet-drive /usr/local/bin/fleet-drive-apply
ARG FLEET_BUILD_SHA=
ENV FLEET_BUILD_SHA=${FLEET_BUILD_SHA}
LABEL org.opencontainers.image.source="https://github.com/uiyunkim-git/claude-fleet" \
      org.opencontainers.image.description="claude-fleet drive (SMB over Tailscale)" \
      org.opencontainers.image.licenses="MIT"
ENTRYPOINT ["/usr/local/bin/fleet-drive"]
