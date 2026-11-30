#!/bin/bash
# Deploy the current origin/main to the API instances on this server.
#   nmkr-deploy                  -> all enabled nmkr-api@<net> instances
#   nmkr-deploy mainnet preprod  -> only these
# Per instance: git pull --ff-only (as nmkr, deploy key), npm ci if package-lock
# changed, wait until no write call (mint/transfer/register) is in flight
# (max 5 min), restart, wait until /api/status answers.
# Local config.<net>.json, watchlists and wallet state are untracked or locally
# modified and are not touched by the pull.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root (sudo nmkr-deploy ...)"; exit 1; }

declare -A PORT=([mainnet]=3003 [preview]=3002 [preprod]=3001)
GIT_SSH='ssh -i /opt/nmkr/.ssh/id_ed25519 -o IdentitiesOnly=yes'

nets=("$@")
if [ ${#nets[@]} -eq 0 ]; then
  for n in mainnet preprod preview; do
    systemctl is-enabled --quiet nmkr-api@$n 2>/dev/null && nets+=("$n")
  done
fi
[ ${#nets[@]} -gt 0 ] || { echo "no enabled nmkr-api@ instances"; exit 1; }

inflight() {   # open write calls in the recent log (START without a result line)
  tail -n 400 "/var/log/nmkr/api-$1.log" 2>/dev/null | awk '
    / START /                                                                   { n++ }
    / -> [0-9]+ \(/ && /POST \/api\/(nft|wallet\/(transfer|send|register))/     { n-- }
    END { print (n > 0 ? n : 0) }'
}

for net in "${nets[@]}"; do
  dir=/opt/nmkr/nmkr-api-$net
  port=${PORT[$net]:-}
  [ -d "$dir/.git" ] && [ -n "$port" ] || { echo "$net: unknown instance, skipped"; continue; }
  echo "== $net ($dir)"
  before=$(sudo -u nmkr git -C "$dir" rev-parse HEAD)
  sudo -u nmkr -H env GIT_SSH_COMMAND="$GIT_SSH" git -C "$dir" pull -q --ff-only
  after=$(sudo -u nmkr git -C "$dir" rev-parse HEAD)
  sudo -u nmkr git -C "$dir" log --oneline -1
  if [ "$before" = "$after" ] && [ "${FORCE:-}" != 1 ]; then
    echo "$net: already up to date, no restart (FORCE=1 to restart anyway)"; continue
  fi
  if ! sudo -u nmkr git -C "$dir" diff --quiet "$before" "$after" -- package-lock.json; then
    echo "$net: package-lock changed -> npm ci"
    sudo -u nmkr -H bash -c "cd '$dir' && npm ci --silent"
  fi
  for i in $(seq 1 60); do
    n=$(inflight "$net"); [ "$n" = 0 ] && break
    echo "$net: $n call(s) in flight, waiting..."; sleep 5
  done
  systemctl restart "nmkr-api@$net"
  for i in $(seq 1 120); do
    curl -s -m 3 -o /dev/null "http://127.0.0.1:$port/api/status" && break; sleep 2
  done
  echo "$net: restarted, $(curl -s -m 10 "http://127.0.0.1:$port/api/status" | python3 -c 'import json,sys; d=json.load(sys.stdin); w=d["wallets"]; print("status", d["status"], "| proof server", d["proofServer"].get("ok"), "| wallets", w.get("synced"), "/", w.get("active"))' 2>/dev/null || echo 'status not reachable yet')"
done
