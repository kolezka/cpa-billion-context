#!/bin/sh
set -eu
# Build in a disposable checkout; never overwrite the serving panel.
root=$(CDPATH='' cd -- "$(dirname "$0")" && pwd)
build=$(mktemp -d)
git clone --quiet https://github.com/router-for-me/Cli-Proxy-API-Management-Center "$build/source"
cd "$build/source"
git checkout --quiet --detach 3866a16878b04c19627ef0db06a33f5cd79878cf
cp "$root/BiliPanel.tsx" "$root/bridge.ts" "$root/downloads.ts" "$root/log-export.ts" "$root/embedded-controls.ts" src/features/plugins/
git apply --unidiff-zero "$root/resource-page.patch"
bun install --frozen-lockfile
bun run build
printf 'Built panel: %s/dist/index.html\n' "$PWD"
