#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }
usage='Usage: ./install.sh [absolute-path-to-a-new-directory]'
if [[ ${1:-} == --help ]]; then printf '%s\n' "$usage"; exit 0; fi
(( $# <= 1 )) || fail "$usage"
app=${1-"$HOME/.local/share/cpa-bili"}
[[ $app == /* ]] || fail "$usage"
[[ ! -e $app && ! -L $app ]] || fail "Destination already exists: $app. Choose a new directory; nothing was overwritten."
repo=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case $(uname -s) in
  Darwin) lib=bili-executor.dylib ;;
  Linux)  lib=bili-executor.so ;;
  *) fail 'This installer supports macOS and Linux.' ;;
esac
for tool in go node npm "${CC:-cc}"; do
  command -v "$tool" >/dev/null || fail "Missing $tool. Install Go 1.26.10, Node.js 24 with npm, and a C compiler, then retry."
done
# Test the installed toolchain, not one Go may download automatically.
export GOTOOLCHAIN=local
[[ $(go version) == 'go version go1.26.10 '* ]] || fail 'Select Go 1.26.10 on PATH, then retry.'
[[ $(node --version) == v24.* ]] || fail 'Select Node.js 24 on PATH, then retry.'

mkdir -p -- "$(dirname -- "$app")"
# This second check is atomic if two installations start at the same time.
mkdir -- "$app" || fail "Cannot create a new destination: $app"
trap 'rc=$?; if (( rc != 0 )); then printf "Install incomplete. Inspect %s before retrying in a new directory.\n" "$app" >&2; fi' EXIT
mkdir -- "$app/plugins" "$app/runtime"
printf 'Building the CLIProxyAPI plugin...\n'
(cd -- "$repo/plugin" && CGO_ENABLED=1 go build -buildmode=c-shared -o "$app/plugins/$lib" .)
printf 'Installing Bili 0.1.219 and checking the paired runtime...\n'
npm install --prefix "$app/runtime" --no-audit --no-fund --save-exact billion-context@0.1.219
pkg="$app/runtime/node_modules/billion-context"
sh "$repo/sidecar/build-entry.sh" "$pkg/dist" "$pkg/dist.paired"
mv -- "$pkg/dist" "$pkg/dist.stock"
mv -- "$pkg/dist.paired" "$pkg/dist"

cat > "$app/bili.json" <<'JSON'
{
  "providers": {
    "http://127.0.0.1:14081": {
      "models": { "my-model": { "context": 128000, "output": 8192 } }
    }
  }
}
JSON
cp -- "$repo/sidecar/start-local.sh" "$app/start-sidecar"
chmod 700 "$app/start-sidecar"
printf '\nInstalled in: %s\n' "$app"
printf '1. Edit the model ID and limits in %s/bili.json.\n' "$app"
printf '2. Start Bili in its own terminal: %q\n' "$app/start-sidecar"
printf '3. Follow README: Connect CLIProxyAPI to the sidecar. Plugin directory: %s/plugins\n' "$app"
printf 'No host files or services were changed.\n'
