# Deploy the plugin on an existing host

First verify the [single-caller setup](../README.md#set-up-one-caller) on a disposable host. Before changing a serving host, keep a copy of the running plugin and its configuration, and let active turns finish. If you have several hosts, start with one that is not serving traffic.

1. Choose an unused IPv4 loopback port for `BILI_CALLBACK_ADDR`, distinct from the host and sidecar ports. Add a provider entry for its exact HTTP origin to Bili's config (for example, `http://127.0.0.1:14081`). Copy the model rows and compression settings from your existing provider entry, but not its credentials or proxy settings.
2. Reload the sidecar configuration with `POST /__bili/config/reload` on its private listener. The response should include the new callback origin. Prefer a reload to a restart: restarting Bili clears its in-memory session index, which matters for conversations without explicit session IDs.
3. Set `BILI_CALLBACK_ADDR` in the CLIProxyAPI service environment. Confirm the [caller-to-sidecar binding](../plugin/README.md#environment), then load the new plugin and restart the host if needed.
4. Send a `bc/<model>` request. In Bili's local UI or `GET /__bili/sessions`, check that the session's `upstreamOrigin` matches the callback origin and its `contextWindow` matches the configured value. A successful response alone does not establish either. In the default `prefix` mode, repeat with the plain model ID and confirm it skips Bili.

If a check fails, keep the host out of rotation. Restore its previous plugin and configuration before returning traffic. Upgrade the sidecar separately using the [managed release guide](../sidecar/MANAGED-RELEASES.md).
