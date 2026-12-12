# Bili for CLIProxyAPI

Keep using your usual client, endpoint, and API key. When a coding conversation gets long, select `bc/my-model` instead of `my-model`: [Bili](https://github.com/ranxianglei/billion-context) can compress older conversation history before CLIProxyAPI calls the same model. Want the ordinary route? Start a conversation with the plain model name. You can try Bili on one conversation without switching every client over.

**If someone has already installed Bili on your host, [skip to using it](#use-it-from-your-client).** If you run the host, you need two components, not four:

| Directory | What it does | Do I need it? |
| --- | --- | --- |
| [`plugin/`](plugin/README.md) | Builds `bili-executor`, a native library loaded by CLIProxyAPI. It recognizes `bc/`, routes the request to Bili, and lets the host call the upstream provider with the original model ID. | **Yes.** Install it on the host. |
| [`sidecar/`](sidecar/README.md) | Builds the matching Bili runtime. It runs as a separate local process, keeps conversation history, and handles compression. The plugin does not start it. | **Yes.** Run it alongside the host. |
| [`panel/`](panel/) | Adds Bili’s dashboard to the CLIProxyAPI Management Center. | **Optional.** You can send requests and check sessions without building a panel. |
| [`integration/native/`](integration/native/README.md) | Starts disposable hosts, sidecars, and test providers to check real requests end to end. | **For contributors.** Do not install these scripts on your server. |

## Install from the CPA plugin store

The store installs the native **`bili-executor` library only**. First prepare and start a [paired Bili sidecar](sidecar/README.md) on the host. Set the [host environment and caller binding](#3-connect-cliproxyapi-to-the-sidecar) before enabling the plugin. Keep the host’s existing `plugins.dir`; you do not need to copy a second library into it.

You can use the project’s own registry without waiting for an official listing. The version in the URL below pins the registry entry, not the plugin binary. Check the [latest release](https://github.com/kolezka/cpa-billion-context/releases/latest) for available ZIPs. Merge this source into `plugins.store-sources` in the host config, then reload the config, open **Plugins** in Management Center, and install **Bili for CLIProxyAPI**. Once it is listed in the official store, the extra source is unnecessary.

```yaml
plugins:
  enabled: true
  store-sources:
    - https://raw.githubusercontent.com/kolezka/cpa-billion-context/v0.1.0/registry.json
```

Choose the ZIP for your **host's** OS and CPU. The `v0.1.0` release has macOS and Linux builds for amd64 and arm64. Windows users need a release with a `windows_amd64` or `windows_arm64` ZIP. Each ZIP contains only the native library (`.dll`, `.dylib` or `.so`) and its license notices. The sidecar and dashboard are separate. The source installer below supports macOS and Linux, not Windows. If you prefer to build both components from source, follow the walkthrough below.

## Set up one caller

This walkthrough is for **one client key on one macOS or Linux machine**. Start with a CLIProxyAPI host that supports native executor plugins and the `model.route` hook. Confirm that your client can get a reply from a plain model first. Bili does not supply a model, provider account, or API key.

You’ll need Git, Go 1.26.10 with a C compiler, Node.js 24 with npm, and `curl` and `jq` for the checks. The commands below use Bash. Try them on a local test host before [updating a serving host](docs/production.md).

### 1. Install the plugin and sidecar

```sh
git clone https://github.com/kolezka/cpa-billion-context.git
cd cpa-billion-context
./install.sh
```

Already cloned the repo? Run just `./install.sh`. It builds the native plugin, installs the pinned `billion-context@0.1.219` package from npm, and checks the stock and patched runtime digests. No `sudo`, API key, host config edit, or service restart. It prints the plugin directory and the next steps.

The default install directory is `~/.local/share/cpa-bili`. To use another location, pass a **new absolute directory** to `./install.sh` and substitute that path below. The installer refuses an existing destination, including a partial installation. After a failure, inspect that directory or retry in a new one; do not overwrite a working install.

### 2. Set your model limits and start Bili

Open the generated `~/.local/share/cpa-bili/bili.json`. Under `http://127.0.0.1:14081`, replace `my-model` with your host’s **unprefixed** model ID. Replace `128000` (context window) and `8192` (maximum output) with that model’s actual token limits. If you already have a Bili policy, copy its `models` and `compress` settings, not its provider credentials.

Start Bili in its own terminal and leave it running:

```sh
"$HOME/.local/share/cpa-bili/start-sidecar"
```

The launcher sets `ACP_HOST` to `127.0.0.1`, uses `BILI_CONFIG_FILE` for the policy you just edited, and sets `BILI_SESSIONS_DIR` to a private history directory under this install. You do not need to export those variables yourself.

From another terminal, `curl -fsS http://127.0.0.1:14001/__bili/health | jq -e '.ok == true'` should print `true`. **Keep the sidecar on loopback.** It receives client credentials for accounting and stores conversation history. Clients should connect to CLIProxyAPI, not directly to Bili.

### 3. Connect CLIProxyAPI to the sidecar

Merge these keys into your existing host YAML; keep your provider and access settings. For `dir`, paste the **absolute plugin directory** printed in step 1. If your host already loads other plugins, keep its existing directory and install just the new library there while the host is stopped.

```yaml
plugins:
  enabled: true
  dir: /absolute/path/to/cpa-bili/plugins
  configs:
    bili-executor:
      enabled: true
      routing_mode: prefix
```

In the directory configured by the host’s `oauth.auth-dir`, add a new `bili.json` auth record containing `{"type":"bili-executor","email":"bili@example.invalid"}`. This identifies the plugin to the host; it is **not** the Bili configuration from step 2 and does not contain a provider credential.

Set the following in the environment of the **CLIProxyAPI process**. For a manually started host, use the same Bash shell you will start it from. For a service, put the resulting three settings in its service configuration; exports in an unrelated terminal do not reach it.

```bash
# Enter the key your client sends to CLIProxyAPI, not the upstream provider key.
IFS= read -rs -p 'CLIProxyAPI client key: ' CLIENT_KEY; printf '\n'
BILI_CALLER_SCOPE=$(printf '%s' "$CLIENT_KEY" | node -e '
  const key = require("node:fs").readFileSync(0);
  if (!key.length) process.exit(1);
  console.log(require("node:crypto").createHash("sha256")
    .update("cli-proxy-api:caller-scope:v1\0").update(key).digest("hex"));')
export BILI_CALLER_SCOPE
export BILI_SIDECAR_URL=http://127.0.0.1:14001
export BILI_CALLBACK_ADDR=127.0.0.1:14081
```

| Host variable | Why it is there | What to set |
| --- | --- | --- |
| `BILI_SIDECAR_URL` | **Host → Bili.** Where the plugin sends a conversation. | The HTTP loopback origin from step 2, including its port. No path or trailing slash. |
| `BILI_CALLER_SCOPE` | **Who may use this sidecar.** Binds one authenticated client key to this history store. | The 64-character lowercase hex value derived above for the host’s API-key caller scope. Recompute it if you rotate the client key. Never put the key itself here. |
| `BILI_CALLBACK_ADDR` | **Bili → host.** Where Bili sends the processed request back for the actual provider call. | An unused IPv4 loopback `host:port`, **without** `http://`. Its HTTP origin must match the key in `bili.json`. If you omit the setting, the port is dynamic; an unmatched policy can silently fall back to a 200,000-token window. |

Start CLIProxyAPI with your usual command and config, or restart your test service with the new settings. **Chat Completions needs no additional flags.** For another client protocol, enable its flags below before starting the host.

## Use it from your client

Keep the same CLIProxyAPI base URL and client key. If the model picker normally says `my-model`, select `bc/my-model` to use Bili or `my-model` to go direct. The provider receives `my-model` in both cases. In OpenClaw, keep the same provider; in Claude Code or Codex, change the model argument. See [client-specific examples](docs/model-routing.md).

To try it without a model picker, set `HOST_URL` to **your CLIProxyAPI origin** (not the sidecar), and `MODEL` to the working plain ID. Use the shell where you set `CLIENT_KEY`, or enter the key again with the hidden prompt above.

```bash
HOST_URL=http://127.0.0.1:8317  # change if your CLIProxyAPI listens elsewhere
MODEL=my-model                 # replace with a model your host already serves
jq -n --arg model "bc/$MODEL" \
  '{model: $model, messages: [{role: "user", content: "Reply with hello."}]}' |
  curl --fail-with-body --silent --show-error \
    -H "Authorization: Bearer $CLIENT_KEY" -H 'Content-Type: application/json' \
    --data-binary @- "$HOST_URL/v1/chat/completions"
```

**Check the route, not just the reply.** The command below lists Bili sessions. Look for your model, the callback origin `http://127.0.0.1:14081`, and the context window you configured. Repeat the request with `--arg model "$MODEL"`: in `prefix` mode it should still answer, without another Bili forward. A short hello checks routing; it does not demonstrate compression.

```sh
curl -fsS http://127.0.0.1:14001/__bili/sessions |
  jq '.sessions[] | {model, upstreamOrigin, contextWindow, requests}'
```

## Optional settings

**Protocol switches** go in the **host** environment. Set the listed variables to `1`; leave unused formats unset. Streaming needs the base switch **and** the streaming switch.

| Client protocol | Base switch | Additional switch for streaming |
| --- | --- | --- |
| OpenAI Chat Completions | None | None |
| Anthropic Messages (e.g. Claude Code) | `BILI_EXPERIMENTAL_MESSAGES_JSON` | `BILI_EXPERIMENTAL_MESSAGES_STREAM` |
| OpenAI Responses (e.g. Codex over HTTP) | `BILI_EXPERIMENTAL_RESPONSES` | `BILI_EXPERIMENTAL_RESPONSES_STREAM` |
| Gemini `generateContent` | `BILI_EXPERIMENTAL_GEMINI_JSON` | `BILI_EXPERIMENTAL_GEMINI_STREAM` |

- **Several callers:** use `BILI_SIDECARS_JSON` **instead of** `BILI_SIDECAR_URL` and `BILI_CALLER_SCOPE`. It maps each caller scope to its own loopback origin. Give each sidecar its own state directory as well. A deliberately shared sidecar shares history; see [caller isolation](plugin/README.md#environment).
- **Default routing:** leave `routing_mode: prefix` for per-request opt-in. Set `routing_mode: all` in the host YAML only if eligible plain-model requests should also use Bili. [Routing rules and exceptions](docs/model-routing.md).
- **Management Center:** skip `BILI_MC_*` for model routing. For management actions that need mutual TLS, `BILI_MC_PORT` selects the separate management port; `BILI_MC_CLIENT_CERT_FILE`, `BILI_MC_CLIENT_KEY_FILE`, and `BILI_MC_CA_FILE` point to the client certificate, its private key, and the trusted CA. [Panel setup and sidecar settings](plugin/README.md#management-center-mtls-link).

## If the first request fails

| Symptom | First check |
| --- | --- |
| The plain model fails too | Check the host URL, client key, model ID, and provider on CLIProxyAPI before debugging Bili. |
| `bc/` returns 403 | Recompute the caller scope from the key **actually used by this client**. Confirm that the running host received it. |
| `bc/` returns 503 | Check sidecar health on `14001` and that the host can bind callback port `14081`. If using containers, `127.0.0.1` must reach the other process in the same network namespace. |
| Replies work but the context window is wrong | Match the callback origin and the unprefixed model ID in `bili.json`; reload Bili’s config after changing it. |

For contributors: [request lifecycle](docs/architecture.md), [test commands and what they verify](docs/verification.md), and [native integration harnesses](integration/native/README.md).

## Credits and license

Mariusz Rakus · [raqz.pl](https://raqz.pl)

Project-owned code is available under the [MIT License](LICENSE). The native executor includes code adapted from CLIProxyAPI; retain its [upstream MIT notice](plugin/LICENSE.host). This project uses [billion-context](https://github.com/ranxianglei/billion-context) for context compression; see also its [acp-kernel](https://github.com/ranxianglei/acp-kernel). The pinned Bili package includes an additional product-attribution term. Keep its [full license](sidecar/LICENSE.billion-context) with the runtime. CLIProxyAPI, the Management Center, and their dependencies retain their own licenses.
