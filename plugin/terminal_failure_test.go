package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestResponsesTerminalReadError(t *testing.T) {
	for _, tc := range []struct {
		name, detail string
		accepted     bool
	}{
		{"provider", `{"error":{"message":"fixture failure","code":"server_error","internal":"private-marker"},"sequence_number":13}`, true},
		{"no-sequence", `{"error":{"message":"private-marker"}}`, false},
		{"callback-bearer", `{"error":{"message":"Bearer synthetic-callback"},"sequence_number":13}`, false},
		// Plain host text gets the host's own `event: error` frame; TestCutStreamEndsWithHostErrorFrame checks its shape.
		{"unstructured", "private-marker", false},
		{"unstructured-secret", "upstream failed api_key=private-marker", false},
		{"negative-sequence", `{"error":{"message":"fixture failure"},"sequence_number":-1}`, false},
		{"fractional-sequence", `{"error":{"message":"fixture failure"},"sequence_number":1.5}`, false},
		{"string-sequence", `{"error":{"message":"fixture failure"},"sequence_number":"13"}`, false},
		{"null-sequence", `{"error":{"message":"fixture failure"},"sequence_number":null}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reads, closes := 0, 0
			host := func(method string, _ any) (json.RawMessage, error) {
				switch method {
				case "host.model.execute_stream":
					return json.RawMessage(`{"status_code":200,"stream_id":"child"}`), nil
				case "host.model.stream_read":
					reads++
					if reads == 1 {
						return json.Marshal(map[string]any{"payload": []byte(`{"type":"response.created","response":{"id":"resp_local"}}`)})
					}
					if reads == 2 {
						return json.Marshal(map[string]any{"error": tc.detail, "done": true})
					}
				case "host.model.stream_close":
					closes++
					return json.RawMessage(`{}`), nil
				}
				t.Fatalf("unexpected %s after %d reads", method, reads)
				return nil, nil
			}
			w := httptest.NewRecorder()
			r := httptest.NewRequest("POST", "/v1/responses", strings.NewReader(`{"stream":true}`))
			r.Header.Set("Authorization", "Bearer synthetic-callback")
			var stopped any
			func() {
				defer func() { stopped = recover() }()
				bridge(config{"", "fixture"}, wireProtocol{"openai-response", "/v1/responses", ""}, "scope", "caller", "Bearer synthetic-callback", host).ServeHTTP(w, r)
			}()
			body := w.Body.String()
			if strings.HasPrefix(tc.name, "unstructured") {
				_, data, ok := strings.Cut(body, "\nevent: error\ndata: ")
				var frame struct{ Error struct{ Message string } }
				want := map[string]string{"unstructured": "private-marker", "unstructured-secret": "upstream failed api_key=[REDACTED]"}[tc.name]
				if stopped != nil || closes != 1 || !ok || json.Unmarshal([]byte(data), &frame) != nil || frame.Error.Message != want || strings.Contains(body, "response.failed") {
					t.Fatalf("plain host error not framed like the host: %q", body)
				}
				return
			}
			if closes != 1 || reads != 2 || !strings.Contains(body, "event: response.created") || strings.Contains(body, "private-marker") || strings.Contains(body, "synthetic-callback") {
				t.Fatalf("unexpected lifecycle or nonpublic output: reads=%d closes=%d", reads, closes)
			}
			if !tc.accepted {
				if stopped != http.ErrAbortHandler || strings.Contains(body, "event: response.failed") {
					t.Fatal("unrecognized detail was forwarded")
				}
				return
			}
			_, data, ok := strings.Cut(body, "event: response.failed\ndata: ")
			var frame struct {
				Sequence int `json:"sequence_number"`
				Response struct {
					ID    string
					Error struct{ Message string }
				}
			}
			if stopped != nil || !ok || json.Unmarshal([]byte(data), &frame) != nil || frame.Sequence != 13 || frame.Response.ID != "resp_local" || frame.Response.Error.Message != "fixture failure" {
				t.Fatal("correlated terminal failure not preserved")
			}
		})
	}
}
