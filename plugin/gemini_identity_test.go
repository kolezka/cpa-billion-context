package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// Standalone Bili reads Gemini conversation identity from the same headers as every other format.
func TestGeminiIdentityAtSidecar(t *testing.T) {
	t.Setenv("BILI_EXPERIMENTAL_GEMINI_JSON", "1")
	t.Setenv("BILI_EXPERIMENTAL_GEMINI_STREAM", "1")
	for _, name := range []string{"X-Session-Id", "X-Session-Affinity", "X-Conversation-Id", "X-Agent-Task-Id", "Session-Id"} {
		for _, stream := range []bool{false, true} {
			t.Run(name, func(t *testing.T) {
				h := http.Header{"Authorization": {"Bearer fixture-client"}, "X-Unrelated-Session": {"private"}}
				h.Set(name, "gemini-conversation")
				sc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if got := r.Header.Get(name); got != "gemini-conversation" {
						t.Errorf("sidecar %s = %q, want the client's value", name, got)
					}
					if r.Header.Get("X-Unrelated-Session") != "" {
						t.Error("unlisted header reached sidecar")
					}
					w.WriteHeader(200)
				}))
				defer sc.Close()
				req := execRequest{Model: "bc/fixture", SourceFormat: "gemini", CallbackID: "scope", Stream: stream, Headers: h, OriginalRequest: []byte(`{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`)}
				if err := runTurn(context.Background(), config{sc.URL, "fixture"}, req, nil, func(r *http.Response) error { _, err := io.Copy(io.Discard, r.Body); return err }); err != nil {
					t.Fatal(err)
				}
			})
		}
	}
}
