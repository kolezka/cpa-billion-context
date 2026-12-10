# Reproduce a result and interpret it

All checks below start disposable processes on loopback with a local provider stub, unless a flag says otherwise. Build the native plugin first (see the [plugin guide](../plugin/README.md#build)) and supply the CLIProxyAPI host executable and the installed original Bili package. Local model traffic does not guarantee an offline process: the host can check public version metadata.

## Routing contract

Use the [four prefix checks](../plugin/README.md#reproduce-the-prefix-checks) from the repository root.

| Real client | Request path at the local provider | Required client observation |
| --- | --- | --- |
| OpenClaw, OpenAI | `/v1/chat/completions` | Provider probe reports success |
| OpenClaw, Anthropic | `/v1/messages` | Provider probe reports success |
| Claude Code | `/v1/messages` | Headless client returns the fixture reply |
| Codex CLI | `/v1/responses` | Client emits the fixture message and `turn.completed` over HTTP streaming |

The [routing driver](../integration/native/openclaw-routing.mts) waits for both model IDs to appear, then samples the Bili forward log and provider request list before each case. A passing pair needs **all three observations**: the client succeeds, the provider gets exactly one request to the expected path with the underlying ID, and the increment in Bili forwards is one for `bc/<model>` and zero for `<model>`. Do not infer bypass from a missing log line if the prefixed positive control also produced nothing. These single-request fixtures do not test compression savings or full agent conversations in OpenClaw.

## Parity with standalone Bili

The Python harnesses in [integration/native](../integration/native/README.md) run the same conversation through standalone Bili (arm A) and through the host with the plugin (arm B). They then compare the provider requests, decoded client replies, stream event shapes and Bili sessions:

- `messages-session-fold.py`: one session with a real fold, per client format and session header.
- `format-parity.py`: Messages, Chat Completions, Responses and Gemini, with and without streaming, plus `--schedule concurrent` and `--schedule restart`. `--real-url` forwards ordinary turns to a real Anthropic endpoint to compare cache usage.
- `plugin-swap.py`: one folded conversation across the rollout from the previous plugin build to this one.

A passing comparison shows that the plugin adds no difference of its own in that fixture. It is not a deployment check and does not measure USD cost.

## Unit and panel tests

Run the Go suite with `go test -race -count=1 ./...` from `plugin`, and the panel tests with `bun test panel/bridge.test.ts`. A green unit suite does not replace the native checks above.
