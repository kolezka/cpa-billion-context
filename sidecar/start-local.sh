#!/usr/bin/env bash
set -eu
umask 077
app=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export ACP_HOST=127.0.0.1 BILI_CONFIG_FILE="$app/bili.json" BILI_SESSIONS_DIR="$app/sessions"
export XDG_CONFIG_HOME="$app/config" XDG_DATA_HOME="$app/data" XDG_STATE_HOME="$app/state" XDG_CACHE_HOME="$app/cache"
exec node "$app/runtime/node_modules/billion-context/dist/index.js" start --port 14001 --no-auto-update
