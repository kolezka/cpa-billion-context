# A request through CLIProxyAPI and Bili

There are two model selections, but only one pass through Bili. The first selects the public route; the second selects the upstream provider. Bili remains the compression engine. The Go adapter neither implements a second archive nor provisions a provider account.

1. The [catalog](../plugin/model_catalog.go) asks the host for every model its credentials serve and advertises each as `bc/<id>`. With `routing_mode: prefix` a plain model request uses its existing route without entering the executor. With `routing_mode: all` the plugin's [model router](../plugin/routing_mode.go) also claims plain requests it can serve and sends them to its own executor.
2. For an opted-in request the [executor](../plugin/executor.go) uses the host's authenticated caller scope to select a private Bili origin. The [route map](../plugin/routes.go) is operator configuration, not a routing hint supplied by the client. An unassigned caller is denied; the executor must not silently send uncompressed history to an ordinary route.
3. The [turn bridge](../plugin/turn.go) checks the original envelope against the negotiated protocol. It sends the request to the assigned Bili process with a private loopback callback and a per-turn bearer. Only selected cooperative headers and the client's own CLIProxyAPI credential cross this boundary, as they would reach a standalone Bili. The callback listener strips that credential and authenticates the turn by its nonce. The nonce is not an upstream provider credential.
4. Bili can process history or run an internal tool before asking for another model response. Its callback invokes host model execution with the underlying ID. The plugin does not force a provider: host routing and upstream credentials still belong to CLIProxyAPI. Selecting the unprefixed ID prevents recursion. An extra provider request caused by an actual tool result is not a routing loop.
5. Replies return through Bili and the executor to the client. JSON, Chat SSE, Responses events and Messages events have different completion rules. A successful final text does not imply identical frames, usage metadata or cancellation behavior.

## Caller, session and process are different boundaries

A caller scope selects a sidecar; a conversation ID selects history inside it. Clients can legitimately reuse the same session ID under different callers. For more than one caller, configure distinct trusted origins **and** start separate Bili processes with separate state directories. The adapter can check addresses; it cannot tell whether two addresses lead to shared storage. Keep companion tools and management endpoints local. A prefix on a model ID is not authorization to use those endpoints.

## Cancellation and planned disable

The [turn signal](../plugin/stream_signal.go) uses a separate loopback request to observe cancellation without forwarding conversation data on the signal channel. Closing a sidecar request is not proof that a nested provider stream has stopped. On the pinned stock host a provider held before its first stream headers could remain open beyond the two-second test window; an opening-only diagnostic host change closed it. That change is not part of the adapter.

For a planned disable, stop new admissions and wait for active turns to finish before unloading. Withdrawing the model alone does not guarantee that a waiting client receives a terminal event. A host hot reload calls `plugin.quiesce`, which the plugin refuses while a turn is active. See the [operator notes](../plugin/README.md) for setup and limits.
