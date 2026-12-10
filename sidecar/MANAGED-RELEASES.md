# Managed private releases

The dashboard's Updates card (version picker, Install, Check, banner "update now") normally drives
the vendor npm self-updater. That would replace the private patched runtime with a public package, so
the private build turns those buttons into a selector over releases an operator approved in advance.
Nothing is downloaded and no package manager runs. The browser only names a version.

## Parts

- `managed-release.mjs`: verifier and launcher. `node managed-release.mjs launch` runs Bili as its
  child, `node managed-release.mjs digest <dir>` prints the digest an operator puts in the manifest.
- `patch-managed-release.mjs`: bundle patch. It pins the output of `patch-embedded-confirm.mjs`, so
  in the Dockerfile it runs right after that patch. `patch-dashboard-controls.mjs` may run after it
 .
- `test/managed-release.test.mjs`: integration test against real `bili start` processes.

## Operator inputs (all required together, else Bili refuses to start, exit 78)

| Variable | Meaning |
| --- | --- |
| `BILI_MANAGED_MANIFEST_FILE` | Approved manifest, read-only to the runtime user |
| `BILI_MANAGED_MANIFEST_SHA256` | sha256 of the manifest file bytes; a mismatch refuses start |
| `BILI_MANAGED_RELEASES_ROOT` | Directory holding one subdirectory per release, read-only |
| `BILI_MANAGED_STATE_DIR` | Writable directory for `request.json`, `active.json`, `outcome.json` |

Optional: `BILI_MANAGED_START_TIMEOUT_MS` (default 120000), `BILI_MANAGED_SETTLE_MS` (default 3000).
Paths must be absolute and normalized. Root is refused as the runtime user.

Manifest (`schema` `bili-managed-releases/1`), exact keys only:

```json
{
  "schema": "bili-managed-releases/1",
  "scope": "node",
  "default": "0.1.219-local.1",
  "releases": [
    { "version": "0.1.219-local.1", "dir": "r1", "digest": "sha256:<64 hex>", "notes": "optional" }
  ]
}
```

`dir` is a plain name under the releases root (no `/`, no `..`). URLs, commands, paths and unknown
keys are rejected. A release is a self-contained package directory (`package.json`, `dist/`,
`node_modules/`, already carrying the mc listener and this patch). The digest covers every path, file
hash and exec bit in the tree; a symlink that leaves the release fails verification.

## Install flow

1. Dashboard POSTs `{"version": "x"}` to `/__bili/update/install`. Only the mTLS listener accepts it
   (plain HTTP gets 403), with the pinned client certificate and Bili's origin check, as for every
   other write. The body must be exactly `{version}` with a version from the manifest.
2. The running process re-reads the pinned manifest and verifies the release (digest, read-only, path
   inside the root, markers). Unknown version is 404, a failed check 409, the running version 200
   `status: "current"`. On success it writes `request.json` and answers 200
   `{accepted: true, status: "restarting", activated: false, requestId, previous}`. This reply is a
   request, not a result.
3. Bili stops itself (SIGTERM). The launcher re-verifies the release, starts it and waits until the new
   child reports itself over HTTP with the expected version, its own pid and the launcher pid, then a
   settle window. Only then is `active.json` updated and `outcome.json` written as `activated`.
4. If the new release fails to start or verify, the launcher restarts the previous release and writes
   `rolled-back` with the reason. If that also fails it writes `failed` and exits non-zero.
5. The dashboard polls `/__bili/update/state` and shows success only when `managed.lastOutcome` for its
   request id says `activated` and `managed.running` is the requested version. A rollback, a mismatch or
   no answer within 240 s is shown as not activated.

Check (`/__bili/update/check`) reports the newest approved release, `source: "managed"`. Downgrade to an
older approved release is a normal install (the dashboard's rollback confirm still applies).

A child exit without a request is not restarted silently: the launcher exits so the container
supervisor (compose restart policy) and logs show the crash. The launcher boots `active.json` first,
then the manifest default.

## Scope and limits

- Scope is `node`: one launcher, one Bili process. `scope: "provider"` (rolling a release across hosts)
  is rejected; that needs a separate rollout controller.
- Install restarts Bili. In-flight model requests through this Bili are cut when it stops, like any
  restart. Schedule installs accordingly.
- Provisioning releases into the root and approving the manifest is an operator step outside Bili.
- A Bili started without the launcher but with managed variables refuses installs (409). Without
  managed variables the mc listener's refusal (409 "install requires a managed Bili release") stays.

## Upgrading from 0.1.218

0.1.219 splits Bili into `dist/chunks/*.js`, and the management patches live in the server chunk
that `dist/index.js` imports `startServer` from. A running 0.1.218 release carries the old embedded
verifier, which looks for the markers only in `dist/index.js`. It answers a dashboard install of a
0.1.219 release with 409 "release failed verification: ... does not carry the private management
patches", and nothing restarts.

So the 0.1.218 to 0.1.219 step is an operator step, not a dashboard install: provision the 0.1.219
release, then use your deployment tooling to install the new launcher and a manifest with
0.1.219 as the default. The new launcher still verifies and boots 0.1.218 (markers in
`dist/index.js`), so 0.1.218 can stay in the manifest for rollback. The launcher boots the version
named in `active.json` before the manifest default, so while 0.1.218 is in the manifest the state
dir's `active.json` (still naming 0.1.218) must be replaced or removed in the same step, or the node
comes back on 0.1.218. Once 0.1.219 runs, dashboard
installs between approved releases work again.

The new verifier also requires `dist/chunks/` and every file in it to be non-writable, like
`dist/index.js` and `dist/`.

## Deployment changes

The Dockerfile now applies `patch-managed-release.mjs` to the 0.1.219 tree (see NATIVE-MANAGEMENT.md
for the order and hashes). Without the managed variables the patch is inert and install keeps refusing.
Operators must provision the following separately: placing the patched package as a read-only release directory, mounting manifest,
root and state dir, setting the variables above and changing `CMD` to
`node /opt/bili/managed-release.mjs launch` (the launcher passes `start --no-auto-update`).

## Validation

```sh
node test/managed-release.test.mjs "$PAIRED_PACKAGE"
```

The test builds fixture PKI and a hardlinked release store, puts failing `npm`/`npx`/`pnpm` first on
PATH and drives real processes: refusals, mTLS and plain HTTP, tampered release, activation with
readback from the new process, downgrade, automatic rollback, launcher re-verification, reboot from
`active.json`, and the dashboard poller against scripted outcomes.

### Browser test

Set `MC_TEST_HOST` to a scratch copy of CLIProxyAPI 8.0.67, `MC_TEST_PLUGIN_DIR` to the matching test plugin directory, and `MC_TEST_HTML` to the built Management Center HTML. Supply `CHROME_BIN` and `PLAYWRIGHT_MODULE` from the existing local test tools. Run `test/managed-release.test.mjs` as above with those variables. This also composes the dashboard controls patch and exercises Check, Upgrade now, and cancellation and confirmation of a private-version downgrade through the authenticated panel. It compares the browser result with the request ID, version and PID reported by the new fixture process. The manifest, certificates and state are disposable. Do not point the fixture at live services or state.
