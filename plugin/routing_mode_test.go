package main

import (
	"encoding/json"
	"os"
	"testing"
)

const routeScope = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func routeDecision(t *testing.T, req map[string]any) (bool, string) {
	t.Helper()
	raw, _ := json.Marshal(req)
	body, err := handleMethod("model.route", raw)
	if err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Result struct {
			Handled            bool
			TargetKind, Target string
		}
	}
	if err := json.Unmarshal(body, &reply); err != nil {
		t.Fatal(err)
	}
	if reply.Result.Handled && (reply.Result.TargetKind != "self" || reply.Result.Target != identifier) {
		t.Fatalf("handled route targets %s %s", reply.Result.TargetKind, reply.Result.Target)
	}
	return reply.Result.Handled, reply.Result.TargetKind
}

func chatRoute(model, format, scope string, stream bool, body string) map[string]any {
	return map[string]any{"SourceFormat": format, "RequestedModel": model, "Stream": stream, "Body": []byte(body), "Metadata": map[string]any{"caller_scope": scope}}
}

func TestModelRouteClaimsOnlySupportedUnprefixedRequestsInAllMode(t *testing.T) {
	t.Setenv("BILI_SIDECARS_JSON", "")
	os.Unsetenv("BILI_SIDECARS_JSON")
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:4201")
	t.Setenv("BILI_CALLER_SCOPE", routeScope)
	t.Setenv("BILI_EXPERIMENTAL_MESSAGES_JSON", "1")
	t.Setenv("BILI_EXPERIMENTAL_MESSAGES_STREAM", "")
	t.Setenv("BILI_EXPERIMENTAL_GEMINI_JSON", "")
	t.Setenv("BILI_EXPERIMENTAL_RESPONSES", "")
	chat := `{"messages":[]}`
	messages := `{"max_tokens":16,"messages":[]}`

	withRoutingMode(t, routingPrefix)
	if handled, _ := routeDecision(t, chatRoute("opus-5.5", "openai", routeScope, false, chat)); handled {
		t.Fatal("prefix mode claimed an unprefixed request")
	}

	withRoutingMode(t, routingAll)
	for _, tc := range []struct {
		name string
		req  map[string]any
		want bool
	}{
		{"chat", chatRoute("opus-5.5", "openai", routeScope, false, chat), true},
		{"chat stream", chatRoute("opus-5.5", "openai", routeScope, true, chat), true},
		{"messages", chatRoute("opus-5.5", "claude", routeScope, false, messages), true},
		{"unassigned caller", chatRoute("opus-5.5", "openai", "other", false, chat), false},
		{"missing caller", chatRoute("opus-5.5", "openai", "", false, chat), false},
		{"disabled messages stream", chatRoute("opus-5.5", "claude", routeScope, true, messages), false},
		{"count_tokens body", chatRoute("opus-5.5", "claude", routeScope, false, `{"messages":[]}`), false},
		{"disabled gemini", chatRoute("gemini-pro", "gemini", routeScope, false, `{"contents":[]}`), false},
		{"disabled responses", chatRoute("opus-5.5", "openai-response", routeScope, false, `{"input":"x"}`), false},
		{"unknown format", chatRoute("embed", "openai-embeddings", routeScope, false, `{}`), false},
		{"empty model", chatRoute("", "openai", routeScope, false, chat), false},
	} {
		if handled, _ := routeDecision(t, tc.req); handled != tc.want {
			t.Errorf("%s: handled = %v; want %v", tc.name, handled, tc.want)
		}
	}
	// generateContent and countTokens look the same to the router; a claimed count would fail with 501.
	t.Setenv("BILI_EXPERIMENTAL_GEMINI_JSON", "1")
	if handled, _ := routeDecision(t, chatRoute("gemini-pro", "gemini", routeScope, false, `{"contents":[]}`)); handled {
		t.Fatal("all mode claimed a bare Gemini request")
	}
}

// The host may register the bc/ catalog before it loads OAuth credentials, leaving it empty until a
// reload. The router claims bc/<model> itself so the prefix works without the catalog.
func TestModelRouteClaimsPrefixedRequestsInEveryMode(t *testing.T) {
	t.Setenv("BILI_SIDECARS_JSON", "")
	os.Unsetenv("BILI_SIDECARS_JSON")
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:4201")
	t.Setenv("BILI_CALLER_SCOPE", routeScope)
	t.Setenv("BILI_EXPERIMENTAL_MESSAGES_JSON", "1")
	t.Setenv("BILI_EXPERIMENTAL_MESSAGES_STREAM", "")
	t.Setenv("BILI_EXPERIMENTAL_GEMINI_JSON", "1")
	t.Setenv("BILI_EXPERIMENTAL_GEMINI_STREAM", "")
	t.Setenv("BILI_EXPERIMENTAL_RESPONSES", "")
	chat := `{"messages":[]}`
	for _, mode := range []string{routingPrefix, routingAll} {
		withRoutingMode(t, mode)
		for _, tc := range []struct {
			name string
			req  map[string]any
			want bool
		}{
			{"chat", chatRoute("bc/opus-5.5", "openai", routeScope, false, chat), true},
			{"messages", chatRoute("bc/opus-5.5", "claude", routeScope, false, `{"max_tokens":16,"messages":[]}`), true},
			{"gemini", chatRoute("bc/gemini-pro", "gemini", routeScope, false, `{"contents":[]}`), true},
			{"unassigned caller gets the executor's 403", chatRoute("bc/opus-5.5", "openai", "other", false, chat), true},
			{"count_tokens body", chatRoute("bc/opus-5.5", "claude", routeScope, false, `{"messages":[]}`), false},
			{"disabled messages stream", chatRoute("bc/opus-5.5", "claude", routeScope, true, `{"max_tokens":16}`), false},
			{"disabled responses", chatRoute("bc/opus-5.5", "openai-response", routeScope, false, `{"input":"x"}`), false},
			{"bare prefix", chatRoute("bc/", "openai", routeScope, false, chat), false},
		} {
			if handled, _ := routeDecision(t, tc.req); handled != tc.want {
				t.Errorf("%s mode, %s: handled = %v; want %v", mode, tc.name, handled, tc.want)
			}
		}
	}
}

// A bare model reaches the executor only after the router claimed it in "all" mode. A reload to "prefix"
// between the route and the turn must not fail the claimed request.
func TestTurnModelKeepsClaimedBareModelAcrossReload(t *testing.T) {
	withRoutingMode(t, routingPrefix)
	if model, ok := turnModel("bc/opus-5.5"); !ok || model != "opus-5.5" {
		t.Fatalf("rejected bc/ model: %q %v", model, ok)
	}
	if model, ok := turnModel("opus-5.5"); !ok || model != "opus-5.5" {
		t.Fatalf("rejected a claimed bare model after reload: %q %v", model, ok)
	}
	for _, bad := range []string{"", "bc/", "bc/bc/opus", " opus", "bc/ opus"} {
		if _, ok := turnModel(bad); ok {
			t.Fatalf("accepted %q", bad)
		}
	}
}
