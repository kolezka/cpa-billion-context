#!/bin/sh
# Build natively; only place a ZIP in the output directory after it passes registration.
set -eu
[ "$#" -eq 4 ] || { echo "usage: $0 <version> <goos> <goarch> <out-dir>" >&2; exit 2; }
version=$1 goos=$2 goarch=$3 out_dir=$4
fail() { echo "release-build: $*" >&2; exit 1; }
repo=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
mkdir -p "$out_dir"
out_dir=$(cd -- "$out_dir" && pwd -P)
printf '%s\n' "$version" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$' || fail "invalid version '$version'"
python=python3
smoke=abi_smoke
case "$goos" in
  linux) lib=bili-executor.so; set -- -ldl ;;
  darwin) lib=bili-executor.dylib; set -- ;;
  windows) lib=bili-executor.dll; smoke=abi_smoke.exe; python=python; set -- -static ;;
  *) fail "unsupported GOOS '$goos'" ;;
esac
case "$goarch" in amd64|arm64) ;; *) fail "unsupported GOARCH '$goarch'" ;; esac

export CGO_ENABLED=1 GOTOOLCHAIN=local
cd "$repo/plugin"
want_go=go$(awk '$1 == "go" { print $2; exit }' go.mod)
[ "$(go env GOVERSION)" = "$want_go" ] || fail "Go is $(go env GOVERSION), go.mod pins $want_go"
[ "$(go env GOOS)/$(go env GOARCH)" = "$goos/$goarch" ] || fail "Go target differs from $goos/$goarch"
[ "$(go env GOHOSTOS)/$(go env GOHOSTARCH)" = "$goos/$goarch" ] || fail "runner is not native $goos/$goarch"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

go test -count=1 ./...
go build -trimpath -buildmode=c-shared -o "$work/$lib" .
"${CC:-cc}" -o "$work/$smoke" "$repo/scripts/release/abi_smoke.c" "$@"
if command -v uv >/dev/null 2>&1; then
  set -- uv run --offline --no-project python
else
  set -- "$python"
fi
"$@" -B "$repo/scripts/release/package_native.py" "$version" "$goos" "$goarch" "$work/$lib" "$work/$smoke" "$out_dir"
