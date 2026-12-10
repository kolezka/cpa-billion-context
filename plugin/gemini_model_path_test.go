package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Gemini carries the model in the URL. A bc/ turn must reach Bili under the underlying model, or Bili
// misses the model row (and its window) that standalone uses.
func TestPrefixedGeminiTurnNamesUnderlyingModel(t *testing.T) {
	t.Setenv("BILI_EXPERIMENTAL_GEMINI_JSON", "1")
	t.Setenv("BILI_EXPERIMENTAL_GEMINI_STREAM", "1")
	for _, tc := range []struct {
		model  string
		stream bool
		want   string
	}{
		{"bc/claude-opus-5-5", false, "/v1beta/models/claude-opus-5-5:generateContent"},
		{"bc/claude-opus-5-5", true, "/v1beta/models/claude-opus-5-5:streamGenerateContent?alt=sse"},
		{"bc/gemini/2.5 pro", false, "/v1beta/models/gemini%2F2.5%20pro:generateContent"},
	} {
		var got string
		sc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			got = r.URL.RequestURI()
			w.WriteHeader(200)
		}))
		req := execRequest{Model: tc.model, SourceFormat: "gemini", CallbackID: "scope", Stream: tc.stream, Headers: http.Header{}, OriginalRequest: []byte(`{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`)}
		err := runTurn(context.Background(), config{sc.URL, "fixture"}, req, nil, func(r *http.Response) error { _, err := io.Copy(io.Discard, r.Body); return err })
		sc.Close()
		if err != nil || !strings.HasPrefix(got, "/bili/google/http://127.0.0.1:") || !strings.HasSuffix(got, tc.want) {
			t.Fatalf("%s stream=%v: path %q err %v, want %q", tc.model, tc.stream, got, err, tc.want)
		}
	}
}
