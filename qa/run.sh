#!/usr/bin/env bash
# Run a Playwright script against the live control plane, signed in with a
# throwaway session (no admin password needed; removed again on exit).
#   qa/run.sh qa/smoke.mjs [args...]
# Needs host Docker and the control plane container on this machine
# (FLEET_SERVER_CONTAINER, default claude-fleet-server). Screenshots go to qa/shots/.
set -euo pipefail
QA=$(cd "$(dirname "$0")" && pwd)
SCRIPT=$(realpath --relative-to="$QA" "${1:?usage: qa/run.sh <script.mjs> [args]}"); shift
SERVER=${FLEET_SERVER_CONTAINER:-claude-fleet-server}
HOSTQA=$QA
if [ -n "${FLEET_HOST_WORKSPACE:-}" ] && [[ $QA == /workspace/* ]]; then HOSTQA="$FLEET_HOST_WORKSPACE${QA#/workspace}"; fi
TOKEN=$(head -c 48 /dev/urandom | base64 | tr -dc A-Za-z0-9 | head -c 32)

db() { docker exec -e T="$TOKEN" -e OP="$1" "$SERVER" node -e '
  const D = require("better-sqlite3"); const c = require("crypto");
  const d = new D("/data/fleet.db"); const h = c.createHash("sha256").update(process.env.T).digest("hex");
  d.prepare("DELETE FROM auth_sessions WHERE ua = ? AND expires < ?").run("qa-run", Date.now());
  if (process.env.OP === "add") {
    d.prepare("INSERT INTO auth_sessions(token_hash, created, expires, ua) VALUES(?, ?, ?, ?)").run(h, Date.now(), Date.now() + 3 * 3600e3, "qa-run");
    const r = d.prepare("SELECT value FROM settings WHERE key = ?").get("canonical_url");
    console.log((r && r.value) || "http://127.0.0.1:7800");
  } else d.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(h);'; }

URL=${QA_URL:-$(db add)}
trap 'db del >/dev/null 2>&1 || true' EXIT
mkdir -p "$QA/shots"
docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$HOSTQA":/qa -w /qa -e QA_URL="$URL" -e QA_TOKEN="$TOKEN" \
  mcr.microsoft.com/playwright:v1.49.0-noble \
  bash -c '[ -d node_modules/playwright ] || npm install --silent --no-audit --no-fund >/dev/null; exec node "$@"' _ "$SCRIPT" "$@"
