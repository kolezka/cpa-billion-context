# Live Bili catalog implementation plan

> **For agentic workers:** Use superpowers:executing-plans for inline execution or superpowers:subagent-driven-development for delegated implementation. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish `bc/<exact host ID>` alongside each current host model without reloading.

**Architecture:** Handle `response.intercept_after` for `model_list` separately from session headers. Mirror the models in the current response, not a new query over all credentials. Keep the existing router and static registrations for compatibility; reconcile the reserved `bc/` entries in the public list against the current plain entries.

**Tech Stack:** Go, CLIProxyAPI native plugin ABI, disposable loopback integration fixture.

**Spec:** `docs/superpowers/specs/2026-12-15-live-bc-catalog-design.md`

## Global constraints

Exact IDs including case and provider namespaces. No hand-maintained mappings, production credentials, service restarts, or changes to unprefixed routing. Preserve catalog metadata and existing response interception for normal model calls.

## Review focus

- A model first appears after plugin initialization, then disappears.
- Mixed-case and provider-qualified IDs are not normalized.
- Existing `bc/` entries never create duplicates, orphans or nested aliases.
- Client-specific catalog shapes retain their selection fields, ordering and boundary IDs.
- An empty list stays empty; non-catalog responses are untouched.

## Task 1: Mirror the live catalog and verify the route

**Files:** `plugin/session_header.go`, new `plugin/live_catalog.go` and `plugin/live_catalog_test.go`, `integration/native/`, `docs/model-routing.md`, `plugin/README.md`.

**Interfaces:** Consume `interceptRequest.Body` for `Kind == "model_list"`; return the replacement body in `interceptResponse.Body` only when changed. Reuse `modelPrefix`, `model.route` and existing callback code.

- [ ] Test the real ABI dispatcher with successive catalog snapshots (empty, `gpt-6.3-astra`, removed) in one plugin instance. Assert exact membership, no duplicates, no alias on a second interception and no orphan after removal. Include provider-qualified IDs and compare decoded metadata, including large numbers. Expect these tests to fail on missing aliases before implementation.
- [ ] Implement the mirror in a separate helper, preserving the host's unprefixed entries. Cover `data[].id`, Codex `models[].slug`, and Gemini `models[].name` (keep `models/` as the resource prefix); check other host list formats against release fixtures. Preserve unknown response shapes. Check Anthropic `first_id`/`last_id` against the actual rows.
- [ ] Run `go test ./...` from `plugin`. Build the native library with `plugin/build.sh` if available, otherwise follow `plugin/README.md`'s Build command. With a disposable host, request `/v1/models` before and after a change to its available credentials without a reload. Send one request for the new alias and check the sidecar receives the turn and the fixture provider receives the exact plain ID. Send the plain ID as a control.
- [ ] Update the listing and routing documentation with the verified behavior. Report any unavailable host/binary/toolchain separately from passing unit coverage.
