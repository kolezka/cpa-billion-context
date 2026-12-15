# Live Bili model aliases

For each plain model in the host's current public catalog, expose `bc/` followed by the exact host ID. The prefixed ID selects Bili; Bili calls the host with the original ID. Adding or removing a model must not require a plugin reload. Do not translate product names, edit the user's provider configuration, or change ordinary routing and access controls.

## Approaches

Use the host's `response.intercept_after` hook for `Kind: model_list` to mirror the current response for the requesting client. The existing `model.route` hook handles execution. A static registration alone is insufficient after a cold start or a catalog update. A polling loop would still serve stale results between polls; a hand-maintained alias list would miss future releases. No host fork or additional HTTP proxy is needed for the model list hook on CLIProxyAPI v8.1.21.
