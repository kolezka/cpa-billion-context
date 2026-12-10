package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestMessagesExplicitIdentityAtSidecar(t *testing.T) {
	t.Setenv("BILI_EXPERIMENTAL_MESSAGES_JSON", "1")
	t.Setenv("BILI_EXPERIMENTAL_MESSAGES_STREAM", "1")
	for _, mode := range []struct{ name, id, affinity string }{
		{"id", "one", ""}, {"affinity", "", "two"}, {"conflict", "one", "two"}, {"neither", "", ""},
	} {
		for _, stream := range []bool{false, true} {
			suffix, streamJSON := "json", "false"
			if stream {
				suffix, streamJSON = "stream", "true"
			}
			t.Run(mode.name+"/"+suffix, func(t *testing.T) {
				h := make(http.Header)
				h.Set("Cookie", "fixture-cookie")
				h.Set("Authorization", "Bearer fixture-client")
				h.Set("X-Unrelated-Session", "private")
				if mode.id != "" {
					h.Set("X-Session-Id", mode.id)
				}
				if mode.affinity != "" {
					h.Set("X-Session-Affinity", mode.affinity)
				}
				sc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					for k, want := range map[string]string{"X-Session-Id": mode.id, "X-Session-Affinity": mode.affinity, "Cookie": "", "X-Unrelated-Session": ""} {
						if got := r.Header.Get(k); got != want {
							t.Errorf("sidecar %s: got %q want %q", k, got, want)
						}
					}
					// As in standalone, Bili sees the client's own credential; the callback hub strips it before the host.
					if r.Header.Get("Authorization") != h.Get("Authorization") {
						t.Errorf("sidecar credential %q, want the client's", r.Header.Get("Authorization"))
					}
					w.WriteHeader(200)
				}))
				defer sc.Close()
				req := execRequest{Model: "bc/fixture", SourceFormat: "claude", CallbackID: "scope", Stream: stream, Headers: h, OriginalRequest: []byte(`{"model":"bc/fixture","max_tokens":512,"stream":` + streamJSON + `,"messages":[]}`)}
				if err := runTurn(context.Background(), config{sc.URL, "fixture"}, req, nil, func(r *http.Response) error { _, err := io.Copy(io.Discard, r.Body); return err }); err != nil {
					t.Fatal(err)
				}
			})
		}
	}
}
