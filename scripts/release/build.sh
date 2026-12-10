#!/bin/sh
# Builds, smoke-tests and packages one native release ZIP on the current runner.
# Usage: scripts/release/build.sh <version> <goos> <goarch> <out-dir>
# Writes <out-dir>/bili-executor_<version>_<goos>_<goarch>.zip.
set -eu

[ "$#" -eq 4 ] || { echo "usage: $0 <version> <goos> <goarch> <out-dir>" >&2; exit 2; }
version=$1 goos=$2 goarch=$3 out_dir=$4
expected_name=bili-executor
expected_repository=https://github.com/kolezka/cpa-billion-context

fail() { echo "release-build: $*" >&2; exit 1; }

repo=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
mkdir -p "$out_dir"
out_dir=$(cd -- "$out_dir" && pwd -P)

echo "$version" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$' \
  || fail "version '$version' is not <major>.<minor>.<patch>[-prerelease]"

case "$goos" in
  linux) lib=bili-executor.so ;;
  darwin) lib=bili-executor.dylib ;;
  *) fail "unsupported GOOS '$goos'" ;;
esac
case "$goarch" in
  amd64) file_arch='x86-64|x86_64' ;;
  arm64) file_arch='aarch64|arm64' ;;
  *) fail "unsupported GOARCH '$goarch'" ;;
esac

export CGO_ENABLED=1 GOTOOLCHAIN=local
cd "$repo/plugin"

want_go=go$(awk '$1 == "go" { print $2; exit }' go.mod)
[ "$(go env GOVERSION)" = "$want_go" ] || fail "Go is $(go env GOVERSION), go.mod pins $want_go"
[ "$(go env GOOS)" = "$goos" ] || fail "runtime GOOS is $(go env GOOS), expected $goos"
[ "$(go env GOARCH)" = "$goarch" ] || fail "runtime GOARCH is $(go env GOARCH), expected $goarch"
[ "$(go env GOHOSTOS)/$(go env GOHOSTARCH)" = "$goos/$goarch" ] \
  || fail "host is $(go env GOHOSTOS)/$(go env GOHOSTARCH), expected native $goos/$goarch"
[ "$(go env CGO_ENABLED)" = 1 ] || fail "CGO_ENABLED is not 1"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

go test -count=1 ./...
go build -trimpath -buildmode=c-shared -o "$work/$lib" .

file "$work/$lib" | grep -Eq "$file_arch" || fail "library architecture mismatch: $(file "$work/$lib")"

if [ "$goos" = linux ]; then dl_flag=-ldl; else dl_flag=; fi
# shellcheck disable=SC2086 # dl_flag is empty or one word
${CC:-cc} -o "$work/abi_smoke" "$repo/scripts/release/abi_smoke.c" $dl_flag
# Registration checks the caller binding. Use a fixture, not the operator's environment.
env -i BILI_CALLER_SCOPE=0000000000000000000000000000000000000000000000000000000000000000 \
  BILI_SIDECAR_URL=http://127.0.0.1:14001 "$work/abi_smoke" "$work/$lib" > "$work/register.json" || fail "ABI smoke failed"
jq -e --arg name "$expected_name" --arg version "$version" --arg repo "$expected_repository" '
  .ok == true
  and .result.metadata.Name == $name
  and .result.metadata.Version == $version
  and .result.metadata.GitHubRepository == $repo
' "$work/register.json" > /dev/null \
  || fail "registration metadata mismatch (want $expected_name $version $expected_repository): $(jq -c '{ok, error, metadata: .result.metadata | {Name, Version, GitHubRepository}}' "$work/register.json")"
echo "registration OK: $expected_name $version $expected_repository"

stage=$work/stage
mkdir "$stage"
cp "$work/$lib" "$stage/$lib"
cp "$repo/LICENSE" "$stage/LICENSE"
cp "$repo/plugin/LICENSE.host" "$stage/LICENSE.host"

zip_path=$out_dir/bili-executor_${version}_${goos}_${goarch}.zip
[ ! -e "$zip_path" ] && [ ! -L "$zip_path" ] || fail "output already exists: $zip_path"
(cd "$stage" && zip -X -q "$zip_path" "$lib" LICENSE LICENSE.host)

listing=$(unzip -Z1 "$zip_path" | LC_ALL=C sort | tr '\n' ' ')
[ "$listing" = "LICENSE LICENSE.host $lib " ] || fail "unexpected ZIP contents: $listing"
unzip -p "$zip_path" "$lib" | cmp -s - "$work/$lib" || fail "ZIP library differs from the tested build"
echo "packaged $zip_path"
