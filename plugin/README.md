# Bili model routing for CLIProxyAPI

The plugin advertises `bc/<id>` for every model the host's credentials serve (`host.auth.models`). The host reads this list at start, on config reload and on plugin load, so `/v1/models` may miss `bc/` models until a reload (after a cold start the host can read it before OAuth credentials load). Requests do not depend on the list: the plugin also claims every `bc/<model>` request through the host's `model.route` hook, in both routing modes. Keep the private sidecar URL and caller binding described below. The nested call uses the selected underlying model and leaves provider selection to CLIProxyAPI.

The plugin setting `routing_mode` (`plugins.configs.bili-executor.routing_mode`) chooses which requests use Bili:

- `prefix` (default): only `bc/<model>`. For example, `bc/opus-5.5` uses Bili and forwards `opus-5.5`; selecting `opus-5.5` directly skips Bili.
- `all`: also every plain model request whose caller has an assigned sidecar and whose wire format is enabled. The plugin claims it through the host's `model.route` hook. Anything else, such as an unassigned caller, embeddings, a disabled format or Anthropic `count_tokens`, keeps its ordinary route. Plain Gemini requests also keep it: the host cannot tell `generateContent` from `countTokens` at routing time, so Gemini clients use `bc/<model>`. Bili's callback for the underlying model does not loop: the host skips the calling plugin's router for nested calls. This needs a CLIProxyAPI build with plugin model routers.

Configure the client with both IDs under the same CLIProxyAPI provider. `bc` is not a separate OpenClaw provider. Anthropic Messages currently needs both `BILI_EXPERIMENTAL_MESSAGES_JSON=1` and `BILI_EXPERIMENTAL_MESSAGES_STREAM=1` for streaming clients. Responses uses its separate flags below. Start the host with the updated environment; the plugin does not provision an upstream credential or launch Bili.

## Callback origin and Bili model policy (required)

Bili picks the model window, output limit, pressure threshold and prompt pack by matching the upstream origin against its `providers` table. With this plugin the upstream origin is the plugin's loopback callback listener, not the provider lane. Bili does not know that origin unless you name it, so it falls back to its 200,000-token default window and folds far too early. The older `bc/` callback marker that `sidecar/patch-native-model-policy.mjs` matched is no longer sent; that patch stays inert with this plugin.

Configure both of these on every node, together with the plugin:

1. In the CLIProxyAPI service environment set `BILI_CALLBACK_ADDR` to a fixed literal IPv4 loopback address and port that nothing else uses, for example `127.0.0.1:14081`. Without it the listener gets a random port on each start and step 2 cannot match it.
2. In the Bili config add a provider whose key is that exact origin, `http://127.0.0.1:14081`, with the same `models` rows and `compress` settings as the existing lane entry. Keep the lane entry. Do not add credentials or a proxy to the callback entry; the plugin holds no provider credential and the host selects the account.

```json
{
  "providers": {
    "https://provider.example.invalid": { "models": { "claude-opus-5-5": { "context": 1000000, "output": 64000, "compress": { "minPressureBenefitTokens": 50000 } } }, "compress": { "maxContextLimit": "20%", "promptPack": "lean" } },
    "http://127.0.0.1:14081": { "models": { "claude-opus-5-5": { "context": 1000000, "output": 64000, "compress": { "minPressureBenefitTokens": 50000 } } }, "compress": { "maxContextLimit": "20%", "promptPack": "lean" } }
  }
}
```

The values above are an example; copy the whole rows, including any per-model `compress` block, from the node's own lane entry. A missing or mismatched callback row is not an error: Bili silently uses its defaults. When you change a lane row, change the callback row the same way.

`BILI_CALLBACK_ADDR` is checked when the plugin registers; a value that is not a literal IPv4 loopback `host:port` stops registration. With a pinned address the listener opens at registration; without one it opens on the first Bili turn. A failed listen, such as a port still held by the previous image, is retried on the next turn rather than cached. A host hot reload quiesces the old plugin image and never shuts it down, so the plugin frees the callback port when quiesce succeeds; the replacement image binds it at registration or on its first turn. Quiesce is refused while a Bili turn is active, and the host then keeps the old image.

For an existing host, use this order (see the [deployment checklist](../docs/production.md)):

1. Add the callback provider entry to the Bili config file, then `POST <BILI_SIDECAR_URL>/__bili/config/reload`. The response lists the loaded provider keys; the callback origin must be among them. Do not restart Bili for this: a Bili restart drops the in-memory session index, and conversations without an explicit session header then start a new Bili session (see below).
2. Set `BILI_CALLBACK_ADDR` in the CLIProxyAPI service environment.
3. Replace the plugin library and restart CLIProxyAPI.
4. Send one `bc/` request, then read that session's row from `GET <BILI_SIDECAR_URL>/__bili/sessions` (or the Bili UI). `contextWindow` must equal the lane's `context` value, not 200,000, and `upstreamOrigin` must be the callback origin. Do not move the node's traffic until this passes.

Locally, `integration/native/messages-session-fold.py run --bili-routes lane` reproduces the wrong window (the run fails on the model-row assertion) and `--bili-routes lane+callback` the correct one.

`integration/native/plugin-swap.py` runs one folded conversation on the previous plugin, applies the steps above, and continues it on the new one. With the reload, a conversation that sends `X-Session-Id` or `X-Session-Affinity`, or no session header at all, stays in the same Bili session with its fold and the lane window, and the provider sees the same cached prefix before and after the swap. A conversation that sends only `X-Claude-Code-Session-Id` gets a new Bili session id once (the previous build did not forward that header for Messages, so Bili had filed it under a history-derived id); the provider still receives the folded history with the same prefix, so only the session statistics split in the Bili UI. If Bili is restarted instead of reloaded, conversations without an explicit `X-Session-Id` or `X-Session-Affinity` lose their fold and resend the full history once, with either plugin build. Old session files stay on disk.

Bili keys its upstream circuit breaker by `host:port`. With the fixed callback origin the circuit now persists across turns: three connection failures to the callback port open it, and Bili probes again after 60 seconds. If the callback port was unreachable (for example during a CLIProxyAPI restart), wait for the cooldown before judging the node.

Rollback: restore the previous plugin library and restart CLIProxyAPI. The extra Bili provider entry and `BILI_CALLBACK_ADDR` are unused by the old plugin and can stay. Conversations that moved at the switch move once more on rollback.

Failures of the local callback listener or of the connection to the Bili sidecar are returned as request-scoped 503 errors, so the host does not cool down the shared plugin credential for them.

## Bili in the Management Center sidebar

Install the built plugin in the host's persistent plugin directory, enable `bili-executor`, and configure `BILI_SIDECAR_URL` and `BILI_CALLER_SCOPE` in the host service environment. Start the Bili sidecar separately. Build the matching Management Center with `sh panel/build.sh` from the repository root (Git and Bun required). Install the printed HTML artifact as the host's `static/management.html`, retaining the old artifact for rollback. Set `management.disable-auto-update-panel: true` to prevent the stock HTML replacing the overlay. Upgrade or roll back the panel and library together. The CLIProxyAPI host binary and OpenClaw do not need patches.

Open `/management.html` over the host's HTTPS Tailscale address, sign in to that same origin and select **Bili**. The sidebar renders the single-sidecar dashboard. Allowlisted reads and a small set of allowlisted actions go through authenticated CLIProxyAPI management requests: billing prices and the passthrough flag in config, notice and host-plugin dismissals, split-brain acknowledgement and per-session conflict clearing. The plugin checks each action's exact body and sends a re-encoded copy to Bili. Session pages accept persona ids such as `agent:main:main|sub:...`: the plugin decodes the id once and sends it re-escaped. Ids that contain a slash, backslash or percent sign cannot open a session page through the panel, even though the acknowledgement and conflict-clear actions accept them; use the local Bili UI for those sessions. Without the Management Center mTLS link below, the raw config file, upstream proxy, prompt pack writes, the summary credential, update check and install, the global conflict clear and the upstream test are refused with a setup message that names the `BILI_MC_*` variables. Other settings (providers, compress) and process controls are always refused with a message pointing to the local Bili UI on the host. The browser does not contact the sidecar or receive the management key inside the embedded UI. The public plugin resource serves no sidecar content. Keep the sidecar bound to loopback; do not forward its port. The host must separately permit management from the intended tailnet clients. Restrict that access with tailnet policy. In `BILI_SIDECARS_JSON` mode there is deliberately no shared sidebar entry, since there is no single administrative UI for all callers.

### Management Center mTLS link

Set all four variables in the plugin host environment to enable the broader action set. Each sidecar gets its own certificates.

- `BILI_MC_PORT`: the sidecar's mutual TLS management port on `127.0.0.1`. It must differ from the `BILI_SIDECAR_URL` port.
- `BILI_MC_CLIENT_CERT_FILE`, `BILI_MC_CLIENT_KEY_FILE`: absolute paths to the PEM client certificate (extended key usage `clientAuth`) and its key.
- `BILI_MC_CA_FILE`: absolute path to the PEM CA that signed the sidecar's server certificate. That certificate must carry the IP SAN `127.0.0.1`.

When the link is configured, every panel write goes to `https://127.0.0.1:<BILI_MC_PORT>` over TLS 1.3 with the client certificate, normal server certificate verification, no proxy, no redirects, no cookies and no browser headers. Reads keep using `BILI_SIDECAR_URL`. The added actions are update check, install of an exact `<major>.<minor>.<patch>[-prerelease]` version, the upstream test, the global conflict clear, `PUT /__bili/config` with exactly `{ "file": "<config JSON text>" }` or `{ "upstreamProxyMode", "upstreamProxy" }`, the summary credential `{ "name", "key": string | null }`, and writing or deleting `packs/user/<name>`. A pack name starts with a letter or digit, uses letters, digits, dot, underscore and dash, and never contains `..`; reads accept the same names. The config file text and proxy pair reach Bili unchanged so Bili validates them. Plugin errors never quote a credential value. If only some variables are set, a path is relative or unreadable, the key does not match, the port is invalid or the handshake fails, every write is refused and nothing falls back to plain HTTP.

## Reproduce the prefix checks

Use a built host executable, the directory containing the native plugin, and the installed original Bili package directory. Each invocation starts a disposable host, Bili process and local provider. OpenClaw must be on PATH for the first two commands. Set `CLAUDE` and `CODEX` to the corresponding native executables for the others.

```sh
node integration/native/openclaw-routing.mts "$HOST" "$PLUGIN_DIR" "$BILI_PACKAGE"
node integration/native/openclaw-routing.mts "$HOST" "$PLUGIN_DIR" "$BILI_PACKAGE" anthropic
PARITY_CLAUDE_BIN="$CLAUDE" node integration/native/openclaw-routing.mts "$HOST" "$PLUGIN_DIR" "$BILI_PACKAGE" anthropic
PARITY_CODEX_BIN="$CODEX" node integration/native/openclaw-routing.mts "$HOST" "$PLUGIN_DIR" "$BILI_PACKAGE"
```

OpenClaw runs its provider probe; Claude Code and Codex CLI must return the fixture text. The checks require the exact upstream endpoint and model plus one Bili forward for the prefixed request and zero for the plain request. The Codex check uses streaming Responses over HTTP, not WebSocket.

## Environment

Set these variables in the CLIProxyAPI host process before startup:

- `BILI_SIDECAR_URL`: trusted local Bili HTTP origin, such as `http://127.0.0.1:14001`. Use a literal loopback address, port and no trailing slash. Do not expose the sidecar or its admin interface.
- `BILI_CALLER_SCOPE`: the single permitted opaque `caller_scope` from the host. Missing or different execution metadata is rejected before opening a sidecar turn. Do not set this to the API key. This binds one principal to one private sidecar.
- Alternatively, set `BILI_SIDECARS_JSON` to a JSON object mapping each permitted caller scope to its own loopback HTTP origin. Omit both single-caller variables in this mode. Provision a separate Bili process **and separate state directory** per caller. The adapter rejects duplicate socket addresses; it cannot verify that two addresses do not proxy to the same process or storage.
- Callers can also be assigned in the plugin settings instead of the environment: `plugins.configs.bili-executor.sidecars` maps each caller scope to its loopback origin, with the same rules as `BILI_SIDECARS_JSON`. The settings map is added to the environment callers and is reloaded with the host config, so a new key does not need a restart. A caller scope set in both places, or two callers sharing an address, rejects the whole config.
- `plugins.configs.bili-executor.shared_sidecar`: one loopback Bili origin for every API key that has no entry of its own. All those keys share that Bili process, its history store and its UI, so use it only when the keys belong to people who may see each other's sessions. A key with its own entry keeps its own sidecar. An unauthenticated request (no caller scope) never gets the shared sidecar.
- `BILI_CALLBACK_ADDR`: fixed callback listener address, see [above](#callback-origin-and-bili-model-policy-required).
- `BILI_EXPERIMENTAL_*`: per-format switches, see below.
- `BILI_MC_*`: optional Management Center mTLS link, see [above](#management-center-mtls-link).

## Build

On macOS, run the following from the `plugin` directory with Go 1.26.10 on `PATH`, cgo enabled and a working C compiler. The repository does not supply the Go toolchain. Build into a fresh directory so an existing library stays untouched:

```sh
go test -race -count=1 ./... &&
PLUGIN_DIR=$(mktemp -d) &&
go build -buildmode=c-shared -o "$PLUGIN_DIR/bili-executor.dylib" .
```

Use `$PLUGIN_DIR` in the same shell for the local fixtures. For a manual run, copy only the shared library into the isolated host's plugin directory according to its platform rules. Do not overwrite a loaded library. The adapted native ABI code in `abi.go` comes from the host-model-callback example at CLIProxyAPI commit `38fe929502f19f7cce03c69c19aacddf30f1ef5e`; its license is in `LICENSE.host`.

For the native Anthropic Messages probe, select a native Claude provider and set `BILI_EXPERIMENTAL_MESSAGES_JSON=1`. Streaming also requires `BILI_EXPERIMENTAL_MESSAGES_STREAM=1`. Local HTTP controls cover a text response and one ordinary streamed tool call followed by a correlated `tool_result`. The tool control compares the same client-side model alias on both routes because it appears in `message_delta.model`.

For non-streaming Gemini `generateContent`, select a native Gemini provider and set `BILI_EXPERIMENTAL_GEMINI_JSON=1`. The HTTP fixture compares standalone Bili with the plugin for a text reply, an ordinary `functionCall` and `functionResponse` exchange, a directly rendered `acp_status` report, and a text part followed by an inline image. The image check compares the MIME type and base64 data at the provider; it does not test image interpretation or restoration. These are scripted HTTP clients, not Gemini CLI. To probe `streamGenerateContent?alt=sse`, also set `BILI_EXPERIMENTAL_GEMINI_STREAM=1`. The text-stream control checks two text chunks and Bili's separate terminal `STOP` event. Neither switch enables token counting.

Known Gemini differences include structured output: standalone Bili preserved `generationConfig.responseSchema`, whereas both host routes sent `responseJsonSchema` with the same schema contents. When the client supplied `responseJsonSchema` directly, all three preserved it. These wire checks do not establish provider enforcement. For both JSON and streaming, a provider response with `promptFeedback.blockReason: "SAFETY"` and no candidates reaches standalone clients with HTTP 200. The ordinary host instead returns HTTP 502, and the plugin reports a sidecar 502 without the original feedback or usage. Separately, both host routes changed the replayed `thoughtSignature` in the streamed ordinary-tool fixture, whether the synthetic provider omitted it or supplied an opaque test value. These tests use a local provider; they do not establish how the host treats a real provider-issued signature.

Chat Completions is the default. `BILI_EXPERIMENTAL_RESPONSES=1` enables the Responses JSON probe. To exercise streaming Responses also set `BILI_EXPERIMENTAL_RESPONSES_STREAM=1`. These switches do not certify protocol parity. Enable only the formats your clients need.

The experimental Responses JSON route supports `POST /v1/responses/compact` via the host's `responses/compact` operation. Local controls verify the returned compaction item, ordered replay with a retained user message, and a provider's 422 validation error. With `stream:true`, standalone Bili accepted the synthetic provider's JSON compaction response; the pinned host rejects the request with HTTP 400 before calling an executor. This does not establish streaming compact support at any real provider. Native Codex on the custom fixture provider uses a different path: it requests a summary via ordinary Responses streaming.

For Anthropic Messages, the adapter passes `X-Session-Id` and `X-Session-Affinity` to the authenticated caller's assigned sidecar, not in the nested request to the provider. Bili 0.1.216 accepts either. If both are present it prefers `X-Session-Affinity`; if neither is present its normal fallback still applies. These headers identify a conversation, not a caller.

Each turn uses the original client body, not the translated payload. The adapter keeps one loopback callback listener per host process and a fresh random turn nonce, calls Bili's path-based proxy, and accepts authenticated callbacks on the negotiated protocol path only until the turn ends. As in standalone use, Bili receives the client's own CLIProxyAPI credential headers so its key accounting matches; the callback listener removes them before the host sees the turn. No inbound authorization, cookies, caller-selected origin or callback credentials are passed to the model provider. The host callback scope and the underlying model are supplied on every nested call; CLIProxyAPI picks the provider. SSE callback chunks are framed for Bili and returned through the host's async executor stream bridge. A nested stream ending without a finish reason is not reported as a successful completion.

The per-turn callback bearer authenticates a single local turn, not a model-provider account. With the matching Bili accounting patch it is excluded from the cache ledger’s key-switch counter. The host selects the actual account; absent a host-provided account identity, that rotation is unknown to Bili. Historical counters are not rewritten.


**Incremental turns:** the adapter does not relay `x-bili-plugin-turn`, `x-bili-turn-id`, or `x-bili-plugin-bypass`. On the pinned Bili server, a marked delta on a model path can enter the management-gated incremental turn handler. An authenticated request to CLIProxyAPI is not necessarily a local management caller, even though the adapter connects to Bili over loopback. Do not treat forwarding those headers as a compatibility fix. Native delta submission and its sequence acknowledgement are not supported by this adapter.

Limits: the sidecar receives allowlisted companion headers for session identity, model budgets, agent identity, request purpose and compression mode. The nested model callback does not forward those headers. Token counting and faithful error/status mapping remain open. Host payload-rule overrides in the translated payload are not applied. A turn times out after five minutes. Do not infer provider cancellation from a client-side `AbortError`: on the stock host a nested SSE provider connection held before its first headers was not closed within two seconds. Do not hot-unload with active turns. For local rollback, stop new opted-in traffic at the caller and wait for existing requests to finish before disabling plugins. The Go suite uses synthetic peers, not Bili or a real client.
