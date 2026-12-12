# Native Management Center actions

This packaging is for a local Bili sidecar paired with the CLIProxyAPI plugin. Management Center login authorizes the person. A dedicated client certificate identifies the plugin to the sidecar. Browsers never receive either process's private key. Do not expose the management port via HAProxy, Tailscale or a public listener.

| Setting | Plugin | Sidecar |
| --- | --- | --- |
| `BILI_MC_PORT` | Destination port on `127.0.0.1` | Dedicated local HTTPS port, not the existing Bili HTTP port |
| `BILI_MC_CA_FILE` | CA used to verify the server | CA used to verify the client |
| `BILI_MC_CLIENT_CERT_FILE`, `BILI_MC_CLIENT_KEY_FILE` | Client certificate and private key | Do not supply |
| `BILI_MC_SERVER_CERT_FILE`, `BILI_MC_SERVER_KEY_FILE` | Do not supply | Server certificate and private key |
| `BILI_MC_CLIENT_SHA256` | Do not supply | SHA-256 of the exact client's DER certificate, not a hash of the PEM text |

Use absolute paths, a private CA per sidecar or equivalent separation, and different server and client keys per pairing. The server certificate must cover the IP address `127.0.0.1`. Use serverAuth and clientAuth respectively. Provision keys through the service's existing secret-management process; keep them out of source, build artifacts, issue bodies and logs. The CA signing key is not a runtime input. Rotation requires provisioning and validating both ends; do not resolve a handshake failure by enabling anonymous HTTP writes or disabling verification.

Set `security.adminRelay` to the boolean `true` in the paired sidecar’s Bili JSON/JSONC file. As in Bili’s native dsh adapter, the listener reads the file on every delegated request; omission, malformed configuration, or `false` denies the operation. Revoking the flag does not require a service restart. The panel cannot grant itself this permission. Client certificates authenticate the connection; they do not replace the file opt-in. The existing plain HTTP loopback port remains for model traffic and panel reads. It is not a fallback for newly delegated writes. Never enable remote access to the legacy UI to work around a panel error.

## Build (0.1.219)

Since 0.1.219 the package splits its code into ES-module chunks under `dist/chunks/`. The Dockerfile installs `billion-context@0.1.219` and `build-entry.sh` applies every patch to a copy of the whole `dist/` tree in this fixed order. Each patch pins the input and output sha256 of every chunk it touches and requires each anchor exactly once, so a different npm version fails the build instead of producing an unreviewed tree. Helpers that one chunk needs from another are exported and imported by name; `dist/index.js` is not changed.

| Step | Chunk | Input sha256 | Output sha256 |
| --- | --- | --- | --- |
| `patch-ref-floor.mjs` | `bili-RHD2IKIY.js` | `25ed02397afc5c3cb966c39f35b7f456f1dcd0fe295348f841e75d9e61f9b3e1` (npm) | `9ba8149a895c013498d32a3b9a17e3ea1e1777ef9f55fce785b0b06a6072c1ec` |
| | `bili-74GWUQYD.js` | `b80c2cf7b12032c21cff15350667774a494d866321af6cd036326f5051b6f8b8` (npm) | `e67504333096960b3e37617aad35512d0477466a287d32290daa788a2e6548e5` |
| `patch-callback-accounting.mjs` | `bili-GMQIBOHH.js` | `8e3f75600cc231e03bd40b83a3d28f39974f400f75d7c6c1a6ab3248e93ea028` (npm) | `3b5dfffd7f15783d5cf1f7eb6f184743bcc0c9436f8bf9315c3e5d60d32bf937` |
| | `bili-Z22UTLRN.js` | `d27277213520d5060b590c0f8b1b10db9357723f5380e6812286a5d64f52c125` (npm) | `3a807def68d26d5ca028a204ad02284bb13fc436e772bf422c1aa7ed0c20d7fe` |
| | `bili-74GWUQYD.js` | `e6750433...` | `1f3477924040f48985ed2bd1cb4e87b9b7c1e12061dbde2c11d7ca7e528a00df` |
| | `bili-KKNVCWT4.js` | `dc185ae0db77487587b36664ae37951ac5fea07d1938dc6cd9bde55e6ce12740` (npm) | `892b529b3a75be397f6bca68e3d7f009ade9b0d83ccb2d4d9da1c7ae9e2ce1f8` |
| `patch-native-model-policy.mjs` | `bili-GMQIBOHH.js` | `3b5dfffd...` | `27a9fb845e17448bae6b4b36ea2b841bdfa95b49fed53825173dd6ab7e30c892` |
| | `bili-Z22UTLRN.js` | `3a807def...` | `3a61510e1ac7f5439b31c6d1d073ff78e4b7173c40c6fc7489c34944c1cd6aa5` |
| | `bili-KKNVCWT4.js` | `892b529b...` | `ddf1aa1a827062cca1e179b8bf5fed77411d8047c9e35e52db98a6ab8ea6eb51` |
| `patch-mc-listener.mjs` | `bili-74GWUQYD.js` | `1f347792...` | `3b3638ab02a84086106f4afceddb98e27dd7c418b29b402b3d85c0b5ec39c1f7` |
| | `bili-KKNVCWT4.js` | `ddf1aa1a...` | `fd7623940d3d10cf846cfb97a9ad59f33c9668c4920222003edb1d4d2b0d4068` |
| `patch-embedded-confirm.mjs` | `bili-KKNVCWT4.js` | `fd762394...` | `2043be425b64a60bef2184421c5e43b0a3013ab8737c63c73820231ca7df0cbb` |
| `patch-managed-release.mjs` | `bili-KKNVCWT4.js` | `2043be42...` | `f795b01f28f7cd4d033c4c156da919f3b5f226d7e8ee0beda80e200cc20c58ea` |
| `patch-dashboard-controls.mjs` | `bili-KKNVCWT4.js` | `f795b01f...` | `2addd8930f0dde83f3b8918feb3bd7bc2c4f68c457c0db7617b8c79112468221` |
| `patch-terminal-turns.mjs` | `bili-74GWUQYD.js` | `3b3638ab...` | `552a9013161d5eacf3bcb13f2282b19fd75e95503163c2e47fcccbe219ad54ac` |

The whole tree is pinned with the managed launcher's digest (`node managed-release.mjs digest <dist>`: every entry's type, path, exec bit and content hash). Stock npm 0.1.219 `dist/` is `sha256:eb88cb50df35695a908a101d08fa2b66695e6ed773c6c5ec92e11045d36769ce`; the paired tree is `sha256:be9f42e303d5c40cc96b8bc182203e9487290891ffbb473be3c62c9506aad88d`. `build-entry.mjs` checks both and the Dockerfile checks the paired digest again.

The management patches run after the accounting and model-policy patches, so the ref-floor, accounting and model-policy code is byte-identical to the build without them. The image re-runs the ref-floor, model-policy and callback-accounting tests on the finished tree. The default command starts the packaged entry with `start --no-auto-update`. Managed updates require the verified launcher and an operator-provisioned store.

To build without the Dockerfile, run `build-entry.sh` from a complete copy of this directory, including `test/`: `patch-native-model-policy.mjs` reads `test/fixtures/model-policy.json` at build time. It works offline, writes a new directory and refuses an existing destination:

```sh
sh sidecar/build-entry.sh "$PKG/dist.stock" "$PKG/dist"
```

## Enabling the link on an existing node

The panel's setup message names only the plugin variables, but the link needs all of these. A stock npm `billion-context` has no mTLS listener, so plugin variables alone change nothing.

1. Run the paired build above (verify its full `dist/` digest against the value above) as the sidecar, keeping the stock package for rollback.
2. Create the identities. Example with OpenSSL, run in an empty directory with `umask 077`:

   ```sh
   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
     -subj '/CN=bili mc CA' -addext basicConstraints=critical,CA:TRUE -keyout ca.key -out ca.crt
   for role in server client; do
     openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
       -subj "/CN=bili mc $role" -keyout $role.key -out $role.csr
     printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=%sAuth\n' $role > $role.ext
     [ $role = server ] && echo 'subjectAltName=IP:127.0.0.1' >> $role.ext
     openssl x509 -req -in $role.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 -extfile $role.ext -out $role.crt
   done
   openssl x509 -in client.crt -outform DER | sha256sum   # BILI_MC_CLIENT_SHA256
   ```

   Give the sidecar `server.crt`, `server.key` and `ca.crt`; give the plugin `client.crt`, `client.key` and `ca.crt`. Keep `ca.key` off the node.
3. Set `security.adminRelay: true` in the sidecar's Bili config file.
4. Set the sidecar variables from the table, then the plugin's four variables, with the same `BILI_MC_PORT`. Paths are as seen inside each process; in containers, mount the certificate directories read-only.
5. Restart both processes so they get the new environment. The plugin then reads the link files on each panel write; Bili reads its files once at startup. A Bili restart drops the in-memory session index (see the plugin README). In Docker Compose with the sidecar in `network_mode: service:<host>`, recreate the sidecar after the host, or it stays in the old network namespace.

Check it from the host's network namespace before using the panel:

- A TLS client without a certificate is refused (`ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED` in Node).
- With `client.crt`, `POST /__bili/update/check` with body `{}` returns 200 and `"ok": true`; a route outside the allowlist, such as `GET /__bili/health`, returns 404.
- In the Management Center, **Bili** > update check no longer shows the `BILI_MC_*` setup message.

A bad sidecar setting stops Bili with an error starting with `[mc] refusing to start:` that names the problem. A 403 that mentions `security.adminRelay` means step 3 is missing.

## Validation

1. In a disposable service home, generate separate fixture identities. Verify normal HTTP health, then verify that a missing, wrong or untrusted client cannot change state via the HTTPS listener.
2. Run the plugin's `integration/native/panel-browser.mjs` with `TEST_BILI_MC_ACTIONS=1` on the paired builds. Check the persisted settings and credential status, not just HTTP 200. The test uses no production credentials.
3. For a real rollout, stage the paired plugin and private sidecar builds and keep the old binaries/configuration for rollback. Check the sidecar instance, the protected panel route, and a normal model request after each canary. Do not test by deleting live packs, changing upstream credentials, or installing a stock npm update. A package that omits the private patch is not a compatible update.
