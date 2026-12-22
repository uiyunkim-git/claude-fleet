# Claude Fleet: notes for Claude Code

A web control plane for Claude Code sessions running on many machines. One
**server** (control plane + web UI) and an **agent** container on every worker.
Workers join over Tailscale with the one-line `install.sh` command from the UI.
Read `README.md` for the user-facing overview. This file covers how the code is
put together and how to change it safely. Deployment-specific notes (paths,
secrets, people) live in `CLAUDE.local.md`, which is gitignored.

## Layout

| Path | What |
|---|---|
| `server/src/index.js` | Express app: auth, enrollment, REST API, RPC allowlist, settings, self-update, canonical-host redirect, `/download/android` |
| `server/src/hub.js` | WebSocket hub: agent connections, UI connections, terminal channels with flow control, requests from the `fleet` CLI, metrics history, agent update tracking |
| `server/src/updates.js` | Update status: compares each image's `FLEET_BUILD_SHA` with the newest successful `images.yml` run on `main` (GitHub compare API) and Claude Code with npm latest. 2 min cache |
| `server/src/jobs.js` | Jobs (`fleet job`): GPU reservation and placement, start/stop through the node's agent, state from the agent's runner list and the run's events |
| `server/src/runs.js` | Packages and run storage (`FLEET_RUNS_DIR`, one folder per run: metrics, log, events, media, artifacts). Runner/SDK endpoints under `/api/run/:id/` (per-run bearer token, mounted before the JSON parser), the UI's under `/api/runs/`, `fleet job fetch` via short-lived read tokens |
| `server/src/docker.js` | Docker Engine API over the socket; `composeUpdate` recreates the server from a helper container |
| `server/src/db.js`, `auth.js` | SQLite (better-sqlite3) schema, settings, events; scrypt password, session cookies (sha256 of token stored) |
| `server/public/` | Vanilla-JS SPA, no build step. `app.js` shell/router/drawer, `views.js` pages and dialogs, `updates.js` update UI, `resources.js` metrics UI, `runs.js` run pages (charts, images, logs, artifacts, comparison), `terminal.js` xterm, `lib.js` `h()` DOM helper |
| `agent/src/index.js` | Agent: enrollment, hub connection, RPC handlers, terminals (node-pty to tmux), config apply (writes `~/.fleet/env`, git config, managed `/etc/claude-code/CLAUDE.md`), self-update, local API at `~/.fleet/agent.sock` |
| `agent/src/sessions.js` | Session lifecycle in tmux (`tmux -L fleet`), workspace folders, GitHub repo create/clone, session status from `claude agents --json`, startup-dialog guard |
| `agent/bin/fleet` | CLI inside sessions: `new`, `start`, `stop`, `rm` (sessions on any node, via the hub's `fleet.session` request; `rm` only deletes sessions made with `fleet new`, recorded as `createdBy`), `nodes`, `job`, `update`, `server-update` |
| `agent/bin/fleet-session` | Launches `claude --dangerously-skip-permissions --remote-control ... [--continue]` |
| `agent/src/jobs.js`, `agent/bin/fleet-runner` | Job runners (`fj-*`, label `fleet.job`) on the host's Docker: stream the package image in, hand the key over once, run the job (no logs, tmpfs `/work`, no swap, tailnet network), then remove container and image and report what is left. An agent update is refused while one runs |
| `agent/sdk/` | Added to every job image by `fleet job pack`: `entry.py` (decrypts private inputs into tmpfs, runs the job, streams its output, watches folders) and `fleetlog.py` (the SDK: log, image, text, artifact with resumable 64 MB chunks). Standard-library Python only |
| `agent/src/drive.js` | Runs and configures the node's `claude-fleet-drive` container (`docker run`/`exec`), reports its status as `info.drive` |
| `drive/` | Drive image: `fleet-drive` (entrypoint: tailscaled + smbd, applies `/drive/conf.json`), `fleet-drive-apply` (agent hands config via stdin), `mount-linux.sh` (served as `/drive.sh`) |
| `install.sh` | Worker installer: writes `.env` + `docker-compose.yml` into the install dir, Tailscale sidecar or host network, GPU, host Docker. Also installs the `fleet-worker` helper. Without root (docker group only) it installs into `~/claude-fleet` and skips installing Docker/NVIDIA toolkit |
| `deploy/unraid/docker-compose.yml` | Control plane compose for an Unraid host behind a reverse proxy |
| `android/` | WebView app (plain Java, no AndroidX). `build-apk.sh` builds a signed APK in Docker |
| `qa/` | Playwright harness against the live control plane (see Testing) |

Protocol (agent ↔ hub, JSON over `/ws/agent`): `hello`, `metrics`, `sessions`,
`rpc`/`rpc_res`, `term_open|data|in|resize|pause|resume|close|exit`, `req`/`res`
(for the `fleet` CLI), `config`, `revoked`, `update_result`, `event`. Browser
calls to agents go through `POST /api/nodes/:id/rpc` and must be in the server's
RPC allowlist.

Jobs: `fleet job pack` builds an image, adds `agent/sdk`, encrypts `--secret` into it and uploads it as a package;
`fleet job submit` queues a run of it; the server places it, the node's agent starts `fleet-runner`; the job reports
through `fleetlog`/`entry.py` to `/api/run/:id/`, and everything is stored in its run folder on the control plane.

## Conventions

- No frameworks and no build step in the UI. Build DOM with `h('tag.class', attrs, ...children)`.
  `h()` renders `0`, so never write `cond && h(...)` where `cond` can be a number; use a boolean.
- Grid children need `min-width: 0` (already global for `.grid > *`) or long text overflows on phones.
- Every UI change must work at phone width (390px): no horizontal scroll, the drawer, the terminal keybar.
- Colors in the resources UI mean risk, not load (a GPU at 100% is fine; VRAM at 99% is not).
- **Don't rebuild what Claude Code already does.** Fleet provisions machines and keeps sessions
  running. Session messaging (`ListAgents`/`SendMessage`, across nodes via Remote Control), phone
  access, push notifications and session status come from Claude Code. Check `claude --help`, its
  subcommands and the docs before adding a feature that touches sessions.
- Session state is Claude Code's own (`claude agents --json`: `busy`/`waiting`/`idle`), matched by
  the session's `--name`.
- Sessions are named `<name> (<node>)` for both `--name` and `--remote-control`: that is what
  ListAgents shows and SendMessage matches (local and across nodes). Avoid `@` in it (ListAgents
  rewrites it to "(at)"). A resumed conversation keeps its old Remote Control title, so the agent
  types `/rename` once when the title changes (`ensureTitle`, remembered in `titles.json`).
- Claude Code start-up dialogs block unattended sessions. The agent pre-seeds `~/.claude.json`
  flags and `guardStartup` presses Esc on known dialogs for 60s. When a new Claude Code release
  adds a dialog, extend that list rather than prompting the user.
- A single slash command sent to a session needs a second Enter to submit.
- Bind mounts given to the host Docker daemon use host paths. Inside a worker, `/workspace` is also
  mounted at `$FLEET_HOST_WORKSPACE`; scripts that call `docker run -v` must translate `/workspace/...`
  to that (see `hostpath()` in `android/build-apk.sh` and `qa/run.sh`).
- The drive: the hub's `driveConfig()` (password, Tailscale key, one link per node by Tailscale IP) goes to
  every agent with the config; a drive whose IP changes triggers `broadcastConfig()`. Samba can't bind to
  Tailscale's /32 interface, so it listens everywhere with `hosts allow` set to tailnet ranges. Keep SMB
  signing negotiable (Windows 11 24H2 requires it). The Unraid kernel's CIFS can't follow DFS links, and
  neither can Android file managers: the `nodes` share mounts every node for real (CIFS inside the drive
  container, hence SYS_ADMIN and no AppArmor) and needs `server min protocol = SMB2_10` for Samsung My Files.
- Never commit secrets. The repo is public.

## Releasing

1. Commit and push to `main`. `images.yml` builds `ghcr.io/uiyunkim-git/claude-fleet-{server,agent}:latest`
   with `FLEET_BUILD_SHA` (about 3–5 min: `gh run watch` or `gh run list -w images.yml`).
2. The UI then shows "Update available" on the control plane and each node.
3. Roll out:
   - Control plane: Settings → Control plane → Update, or `fleet server-update` from a session.
     The web UI disconnects for ~15s; the result appears in the card and as a toast.
   - Workers: node page → Update agent, Nodes → Update N nodes, or `fleet update` on that node.
     Updating a node restarts all its sessions; they come back with `--continue`, but a turn in
     progress is interrupted. Check that no session there is Working first.
4. Verify on the live system (Testing below), not just by reading code.

The Android app only needs rebuilding when `android/` changes: `android/build-apk.sh <signing dir> <out.apk>`.

## Testing

- Syntax: `node --check` on changed JS files; `bash -n install.sh`.
- Live UI: `qa/run.sh qa/smoke.mjs` visits every page at desktop and phone size, saves screenshots
  to `qa/shots/`, and fails on page errors, 5xx responses or horizontal overflow. It signs in with a
  throwaway session row it deletes afterwards, so no password is needed. Write focused scripts next
  to it (import from `qa/lib.mjs`) for the feature you changed, and look at the screenshots with Read.
- Agent behaviour: `docker exec -u dev claude-fleet-agent tmux -L fleet capture-pane -p -t <session>`
  shows what a session's screen looks like; `claude agents --json` inside the container shows status.
- Unreleased agent/server changes can be tested before pushing by building the image locally with the
  same tag (`docker build -t ghcr.io/uiyunkim-git/claude-fleet-agent:latest agent`) and
  `docker compose up -d` (no pull) in the install dir. CI's image replaces it on the next update.
