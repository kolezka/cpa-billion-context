# Native integration checks

Each harness starts disposable CLIProxyAPI, Bili and provider processes on loopback. Run from the repository root with the [built plugin](../../plugin/README.md#build), a CLIProxyAPI host executable and the installed Bili package. None of them need production credentials.

## Live model aliases

```sh
uv run --no-project python integration/native/live-catalog.py "$HOST_BIN" "$PLUGIN_DIR" "$BILI_PACKAGE"
```

On CLIProxyAPI v8.1.21 the fixture adds, disables and re-enables a synthetic credential after the file watcher starts. It checks the plain and prefixed IDs, then compares both Chat Completions routes at the loopback provider and in Bili's forward log.

## OpenClaw translated Messages streams

With OpenClaw on `PATH`, run the native client against an isolated host, Bili process and scripted provider:

```sh
node integration/native/openclaw-routing.mts "$HOST_BIN" "$PLUGIN_DIR" "$BILI_PACKAGE" anthropic-from-responses
node integration/native/openclaw-routing.mts "$HOST_BIN" "$PLUGIN_DIR" "$BILI_PACKAGE" anthropic-from-openai
```

Both modes use the Messages client API. The first translates upstream Responses events; the second translates Chat Completions. Each checks successful client completion, the underlying model ID, one Bili forward for the prefixed request, and no Bili forward for the ordinary request. The Responses case guards against treating several translated SSE events in one host read as one JSON object. The older adapter fails that case with `upstream_stream_truncated`.

These are local-provider integration checks, not real-provider parity or deployment checks. The Go regression `TestTypedStreamCoalescedFrames` runs in CI; these native commands additionally require a host binary, Bili package and OpenClaw installation.

## Management Center browser check

With Playwright Core and Chromium available, run:

```sh
node integration/native/panel-browser.mjs "$HOST_BIN" "$PLUGIN_DIR" "$MANAGEMENT_HTML" "$BILI_PACKAGE"
```

Set `CHROME_BIN` for a system Chromium executable or `PLAYWRIGHT_MODULE` for a separately installed Playwright Core module. The test starts local services with temporary state and fixture credentials. It signs in, opens Bili, follows the Config link inside the opaque iframe, saves a price, and checks the sidecar actually stored it. It also checks that an unauthenticated or public write cannot change the price. It never needs production credentials.

To exercise actions that require the private Bili management listener, pass the patched Bili package to the same command with `TEST_BILI_MC_ACTIONS=1`. This mode needs OpenSSL. It generates a fresh test CA and separate client/server certificates, uses fixture-only service homes and a loopback dummy provider, and removes the test identities after the run. Never supply production client identities or provider credentials.

The browser saves a full configuration from the quick editor, changes the fixture's proxy mode, saves and removes a dummy provider credential, and cancels then confirms deletion of a test prompt pack. It checks the resulting sidecar state independently. It does not download an update, install a release or modify an external provider. A green run is not evidence of a production upgrade or of a deployment to any node.

Set `TEST_BILI_REPORT_DOWNLOADS=1` to verify real browser downloads for a disposable, locally generated session. The Markdown must match the authenticated report for that session byte for byte; the PNG must decode as a nonempty image. No production session or upstream is used.

### Stored dashboard evidence

With `TEST_BILI_MC_ACTIONS=1 TEST_BILI_REPORT_DOWNLOADS=1`, run `panel-browser.mjs` once with `TEST_BILI_CONDITIONAL_CONTROLS=session` and once with `TEST_BILI_CONDITIONAL_CONTROLS=all`. Each run creates its own HOME, generates two synthetic turns, stops its disposable sidecar and seeds its legacy JSON snapshot with one compression block and one conflict. The browser checks both tree modes, the downloaded block Markdown, and independent native readback after clearing the conflict. The two modes do not share data. No real session or provider is needed.

### Anthropic session continuity

`messages-session-fold.py` runs a disposable CLIProxyAPI host, Bili sidecar and synthetic Messages provider. Use absolute paths for the host executable, Bili package, built plugin directory and a credential-free model policy with a single provider profile. The provider emits a `compress` tool call; the test requires one actual fold, one session, the original chapter removed from subsequent requests, and three more completed client turns. It does not measure real provider cache hits or USD. `--format messages|chat|responses|gemini` selects the client API (default `messages`; every turn streams).

```sh
for format in messages chat responses gemini; do
  for header in id affinity conflict none; do
    for arm in standalone plugin; do
      python3 integration/native/messages-session-fold.py run --arm "$arm" --format "$format" \
        --host "$HOST" --bili "$BILI" --plugin-dir "$PLUGIN_DIR" --config "$POLICY" \
        --model claude-opus-5-5 --session-header "$header" --out "$OUT/$arm-$format-$header.json"
    done
    python3 integration/native/messages-session-fold.py compare \
      "$OUT/standalone-$format-$header.json" "$OUT/plugin-$format-$header.json"
  done
done
```

`format-parity.py` covers the other client formats. Each arm starts its own host, Bili sidecar and Anthropic provider stub, then runs a three-turn conversation for Messages, Chat Completions, Responses and Gemini, each with and without streaming. `compare` requires identical provider requests (system, tools, messages, cache markers), identical decoded client replies and stream event shapes, the same `X-Bili-Session`, and the same Bili sessions, including the model row and context window Bili picked. `--schedule concurrent` runs all eight cases in parallel; `--schedule restart` stops and starts host and Bili (same Bili state directory) before the third turn:

```sh
python3 integration/native/format-parity.py run --arm standalone --host "$HOST" --bili "$BILI" --plugin-dir "$PLUGIN_DIR" --config "$POLICY" --out "$OUT/a.json"
python3 integration/native/format-parity.py run --arm plugin --host "$HOST" --bili "$BILI" --plugin-dir "$PLUGIN_DIR" --config "$POLICY" --out "$OUT/b.json"
python3 integration/native/format-parity.py compare "$OUT/a.json" "$OUT/b.json"
```

Create an empty `$OUT` directory first. The `conflict` case sends distinct header values and checks Bili's precedence. The comparison reports unnormalized hashes separately; the cross-run comparison ignores generated wall-clock stamps. The hashes describe parsed request components, not the provider's internal cache keys.

Known differences, both outside the plugin:

- Bili 0.1.218 sets no `foldCount`, counts one request fewer and writes no ledger rows for Gemini sessions. The fold check uses the stored block for Gemini and requires no ledger rows on both arms.
- A provider stream cut mid-reply: the client gets the same events up to the error and the same error text. In Chat the host's handler stops at the first error chunk, so the plugin's stream interceptor appends Bili's `data: [DONE]` to Bili's error chunk and the client gets Bili's exact bytes. In Responses standalone Bili then also sends `response.failed`; the host's Responses framer drops every frame after `event: error` whatever its chunking, so no plugin hook can deliver it. `compare` allows exactly that Responses tail and nothing else.

With `--real-url <origin> --real-token-env <VAR>` the provider stub forwards every ordinary turn, unchanged, to a real Anthropic Messages endpoint and records the usage it returns (`input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`). The fold turn (the `compress` tool call) and the truncation probe stay synthetic, so the fold is deterministic. Each arm salts its system prompt so the two arms cannot share cache entries; the salt is removed before hashing, so `compare` still works. Assistant turns are fixed text so both arms send the same history. This costs real tokens; use a small model.

### Upgrade from the previous plugin

`plugin-swap.py` checks the rollout in `plugin/README.md` on one conversation. It runs a folded Messages conversation through `--old-plugin-dir` with a Bili config that names only the lane, adds the callback entry, swaps the plugin and continues. It passes when every post-swap request still carries the summary instead of the chapter and the last old request's cached prefix is a byte-identical prefix of the first new one. A changed Bili session id is reported, not failed. `--identity id|affinity|none|claude-code` picks the client session header. `--restart reload` (the default) hot-reloads the Bili config; `--restart both` restarts Bili and fails for `none` and `claude-code`, which is the negative control.

```sh
python3 integration/native/plugin-swap.py --identity none --host "$HOST" --bili "$BILI" --config "$POLICY" \
  --old-plugin-dir "$OLD_PLUGIN_DIR" --new-plugin-dir "$PLUGIN_DIR" --out "$OUT/swap-none.json"
```

`overhead.py A.json ... -- B.json ...` prints per-case turn latency for two sets of `format-parity.py` results, for example the plugin with and without its response interceptor. Loopback stub timings compare builds on one machine; they are not absolute costs.
