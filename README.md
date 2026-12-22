# Claude Fleet

A self-hosted control plane for running many [Claude Code](https://claude.com/claude-code) sessions across many machines.

- **One web UI** for every node and session: live terminals (xterm.js over WebSocket), GPU/CPU/memory, start/stop/restart, new sessions from empty folders, existing folders or git clones.
- **One-line workers.** `curl … | sudo bash` on any Linux box installs Docker (and the NVIDIA Container Toolkit if there's a GPU), joins your Tailscale tailnet, pulls the agent image and enrolls with the control plane.
- **Sessions that don't die.** Each project folder runs one Claude Code session in tmux inside the worker container, with `--dangerously-skip-permissions`, **Remote Control** on (so it also shows up in claude.ai/code and the Claude app), and `--continue` so the folder's conversation resumes after restarts, crashes and reboots.
- **Jobs on any node's GPUs, tracked like wandb.** `fleet job pack` turns a Docker build folder into a package (private inputs encrypted inside it); `fleet job submit` runs it on free GPUs of any node. The node keeps nothing: no logs, the work folder is in memory, and the image is removed afterwards. Metrics, live logs, sample images and checkpoints (resumable uploads of any size) come back to the control plane, with charts that overlay runs, an image gallery, log search and downloads on the Jobs page, and `fleet job logs/fetch` in sessions. Jobs use the `fleetlog` SDK, or fleet watches their output folder.
- **One drive for every workspace.** Each node shares its workspace over SMB on the tailnet; Settings → Drive gives a one-line command that mounts all of them as one network drive on Windows (`W:`) or Linux (`/mnt/fleet`), back after every reboot. Android file managers open it too (the `nodes` share). Files are read and written directly on the node they live on.
- **Claude Code does the rest.** Fleet only provisions and supervises. Talking to sessions from a phone, sessions messaging each other across nodes (`ListAgents`/`SendMessage`), push notifications and session status all come from Claude Code itself through Remote Control. Fleet doesn't rebuild those.

```
 browser ──https/wss──▶ control plane (server/) ◀──wss over Tailscale── agent container (agent/) on each worker
                          SQLite, auth, relay                            tmux ▸ claude --remote-control --continue …
```

## Layout

| Path | What |
| --- | --- |
| `server/` | Control plane: Express + `ws`, SQLite, static SPA in `server/public` |
| `agent/` | Worker image: Ubuntu 24.04, Node 22, Python, uv, gh, build tools, Claude Code, the agent daemon, `fleet` CLI |
| `drive/` | Drive image (Samba + Tailscale) that each agent runs next to itself, and the Linux mount script |
| `install.sh` | One-line worker installer |
| `deploy/unraid/` | Compose file for the control plane on Unraid |
| `.github/workflows/images.yml` | Builds `ghcr.io/<owner>/claude-fleet-server`, `claude-fleet-agent` and `claude-fleet-drive` |

## Running the control plane

```sh
mkdir -p /srv/claude-fleet && cd /srv/claude-fleet
cp deploy/unraid/docker-compose.yml .
cat > .env <<EOF
FLEET_ADMIN_PASSWORD=change-me-please
FLEET_TS_AUTHKEY=tskey-auth-...        # used in worker install commands
FLEET_PUBLIC_URL=http://100.x.y.z:7800 # how workers reach this server over Tailscale
TAILSCALE_IP=100.x.y.z
EOF
docker compose up -d
```

The UI binds only to the Tailscale IP and localhost. Put it behind a reverse proxy with HTTPS if you expose it further; set `FLEET_SECURE_COOKIE=1` then.

## Adding a worker

Open **Add worker** in the UI, pick an enrollment token and copy the command. It looks like:

```sh
curl -fsSL https://raw.githubusercontent.com/uiyunkim-git/claude-fleet/main/install.sh \
  | sudo bash -s -- --server http://100.x.y.z:7800 --token fe_… --ts-authkey tskey-auth-…
```

No sudo but Docker access (docker group)? Pipe into `bash -s --` instead of `sudo bash -s --`: it installs into `~/claude-fleet` and expects Docker (and, for GPUs, the NVIDIA Container Toolkit) to be set up already.

Then open the node in the UI and click **Sign in to Claude** to log in with your subscription. Every session on that node shares the login.

On the worker, `fleet-worker status|logs|update|shell|uninstall` manages the install (`/opt/claude-fleet`, `/mnt/user/appdata/claude-fleet-worker` on Unraid, or `~/claude-fleet` without sudo).

### Networking

- If the host is already on the tailnet and can reach the server, the agent uses host networking.
- Otherwise a `tailscale/tailscale` sidecar container joins the tailnet as `fleet-<name>` and the agent shares its network namespace. Only outbound connections are needed: the agent dials the control plane.

### Drive

Every agent runs a `claude-fleet-drive` container next to itself. It joins the tailnet as `fleet-drive-<node>` (with the Tailscale auth key from Settings) and shares the node's workspace as `\\<its Tailscale IP>\workspace`, user `fleet`, files owned like the sessions' own. Every drive also serves a `fleet` share whose folders are DFS links to each node's `workspace`, so a computer mounts one share and then talks to every node directly; nothing passes through the control plane. Android file managers can't follow DFS links, so every drive also serves a `nodes` share with the same folders as real mounts (its own workspace bind mounted, the others mounted over SMB and relayed through this drive). SMB is reachable from tailnet addresses only and needs SMB 2.1 or later (Windows and Linux use 3.1.1); WireGuard already encrypts the traffic, so SMB encryption is off. Kernel oplocks keep a client's cache honest when a session edits a file. Linux kernels without CIFS DFS support get one mount per node instead.

## Security model

Sessions run with permissions bypassed and passwordless sudo **inside the container**. The container sees only `/workspace` (the host folder you chose), its own home volume and the GPUs. Treat anyone with the admin password as having a shell on every worker. Enrollment tokens can be revoked; removing a node revokes its credentials.
