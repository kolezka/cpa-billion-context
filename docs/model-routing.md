# Select Bili per request

Use the same CLIProxyAPI provider and client credential for both routes. The model ID selects the route. For example, if the host already serves `opus-5.5`, choosing `bc/opus-5.5` sends the request through the local Bili sidecar. Bili calls back into the host for `opus-5.5`; it does not call the prefixed alias again. Choosing `opus-5.5` directly leaves Bili out of the request, unless the plugin's `routing_mode` is `all`. A conversation with tools may legitimately make several model requests.

## Configure an isolated host

1. Verify the plain model works before adding the plugin. The plugin does not create a provider, model or upstream credential.
2. [Build the native executor](../plugin/README.md) and load it into a disposable CLIProxyAPI host. Start the original Bili process separately on loopback. Configure `BILI_SIDECAR_URL` and `BILI_CALLER_SCOPE` in the host environment. Use the host's authenticated caller scope, not the client API key. Keep the sidecar management interface private.
3. Choose the routing mode in the plugin settings (`plugins.configs.bili-executor.routing_mode` in the host config, or the plugin form in the Management Center):
   - `prefix` (default): only `bc/<model>` goes through Bili. A plain model ID skips it.
   - `all`: every plain model request also goes through Bili, if its caller has an assigned sidecar and its wire format is enabled in step 4. Other requests, such as an unassigned caller, embeddings, a disabled format or a plain Gemini request, keep their ordinary route. `bc/<model>` still works.

   To let more API keys use Bili, add each caller scope with its own sidecar origin under `plugins.configs.bili-executor.sidecars`. It works like `BILI_SIDECARS_JSON` and takes effect on config reload. To let every key use one Bili instead, set `shared_sidecar: http://127.0.0.1:<port>`; those keys then share its history.

   The plugin mirrors the host's current `/v1/models` response. For example, when `gpt-6.3-astra` appears, `bc/gpt-6.3-astra` appears in the same list. When the host removes the model, the alias disappears too. Refresh the client's model list; no host restart, plugin reload or alias configuration is required. The prefix selects the plugin through `model.route`; it does not grant access or enable a disabled protocol.
4. Choose the wire protocol the client uses. Chat Completions is the default. For streaming Anthropic Messages, enable `BILI_EXPERIMENTAL_MESSAGES_JSON=1` and `BILI_EXPERIMENTAL_MESSAGES_STREAM=1`. For streaming OpenAI Responses, enable `BILI_EXPERIMENTAL_RESPONSES=1` and `BILI_EXPERIMENTAL_RESPONSES_STREAM=1`.
5. Set `BILI_CALLBACK_ADDR` and add the matching callback entry to the Bili config, as described in [Callback origin and Bili model policy](../plugin/README.md#callback-origin-and-bili-model-policy-required). Without it Bili uses a 200,000-token window.
6. Start the host with this environment. Check its authenticated `/v1/models` response for both names.

## Select and check the route

- **OpenClaw:** keep one CLIProxyAPI provider. If its name is `cliproxyapi`, select `cliproxyapi/bc/opus-5.5` or `cliproxyapi/opus-5.5`. The provider name is OpenClaw configuration; the ID sent on the wire is `bc/opus-5.5` or `opus-5.5`.
- **Claude Code:** point the Anthropic base URL at the host. Change only `--model` between the prefixed and plain IDs.
- **Codex CLI:** configure an OpenAI Responses provider pointing at the host's `/v1` base URL. Change only `-m` between the two IDs. The paired check uses HTTP streaming, not WebSocket.

Run the [four isolated client checks](../plugin/README.md#reproduce-the-prefix-checks). Each pair checks the downstream endpoint and exact model, plus one Bili forward for the prefixed request versus zero for the plain request. OpenClaw runs provider probes; Claude Code and Codex CLI must return the local provider's fixture text. A successful response alone cannot distinguish the two paths.

If the plain model is missing, fix the host route first. If only the prefixed model is missing, check plugin registration and the host process environment. If the prefixed request is denied, verify the caller-to-sidecar assignment rather than exposing the sidecar or putting credentials in a request header intended for session identity.
