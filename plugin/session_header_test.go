package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func interceptResult(t *testing.T, method string, req map[string]any) interceptResponse {
	t.Helper()
	raw, _ := json.Marshal(req)
	out, err := handleMethodWithHost(method, raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	var env struct {
		OK     bool
		Result interceptResponse
	}
	if err := json.Unmarshal(out, &env); err != nil || !env.OK {
		t.Fatalf("envelope %s: %v", out, err)
	}
	return env.Result
}

// The host forwards only headers an interceptor changed (diff against the executor's),
// so the session must arrive under a private name and be renamed here.
func TestInterceptorPublishesBiliSession(t *testing.T) {
	private := http.Header{privateSessionHeader: {"sess-1"}, "Content-Type": {"text/event-stream"}}
	for _, tc := range []struct {
		method string
		req    map[string]any
	}{
		{"response.intercept_stream_chunk", map[string]any{"ChunkIndex": -1, "ResponseHeaders": private}},
		{"response.intercept_after", map[string]any{"Kind": "execution", "ResponseHeaders": private}},
	} {
		got := interceptResult(t, tc.method, tc.req)
		if got.Headers.Get(sessionHeader) != "sess-1" {
			t.Fatalf("%s: client header = %q, want sess-1", tc.method, got.Headers.Get(sessionHeader))
		}
		if len(got.ClearHeaders) != 1 || got.ClearHeaders[0] != privateSessionHeader {
			t.Fatalf("%s: private header not cleared: %v", tc.method, got.ClearHeaders)
		}
	}
	// Plain responses, payload chunks and other kinds stay untouched.
	for _, tc := range []struct {
		method string
		req    map[string]any
	}{
		{"response.intercept_stream_chunk", map[string]any{"ChunkIndex": -1, "ResponseHeaders": http.Header{"X-Other": {"1"}}}},
		{"response.intercept_stream_chunk", map[string]any{"ChunkIndex": 0, "ResponseHeaders": private}},
		{"response.intercept_after", map[string]any{"Kind": "count_tokens", "ResponseHeaders": private}},
	} {
		if got := interceptResult(t, tc.method, tc.req); len(got.Headers) != 0 || len(got.ClearHeaders) != 0 {
			t.Fatalf("%s %v: unexpected change %+v", tc.method, tc.req, got)
		}
	}
}

func TestRegisterDeclaresSessionInterceptors(t *testing.T) {
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:1")
	t.Setenv("BILI_CALLER_SCOPE", strings.Repeat("ab", 32))
	out, err := handleMethodWithHost("plugin.register", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	var env struct {
		Result struct {
			Capabilities map[string]any `json:"capabilities"`
		}
	}
	if err := json.Unmarshal(out, &env); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"response_interceptor", "response_stream_interceptor"} {
		if env.Result.Capabilities[key] != true {
			t.Fatalf("capability %s = %v", key, env.Result.Capabilities[key])
		}
	}
}
