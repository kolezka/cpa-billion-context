package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestChatChunkAfterChoiceFinish(t *testing.T) {
	for _, tc := range []struct {
		name, last string
		valid      bool
	}{
		{"usage", `{"choices":[],"usage":{"completion_tokens":3}}`, true},
		{"other choice", `{"choices":[{"index":1,"finish_reason":"length"}]}`, true},
		{"null chunk", `null`, false},
		{"finished choice", `{"choices":[{"index":0,"delta":{"content":"late"}}]}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parts := []string{`{"choices":[{"index":0,"finish_reason":"stop"}]}`, tc.last}
			closes := 0
			host := func(method string, _ any) (json.RawMessage, error) {
				switch method {
				case "host.model.execute_stream":
					return json.RawMessage(`{"status_code":200,"stream_id":"id"}`), nil
				case "host.model.stream_read":
					p := parts[0]
					parts = parts[1:]
					return json.Marshal(map[string]any{"payload": []byte(p), "done": len(parts) == 0})
				case "host.model.stream_close":
					closes++
					return json.RawMessage(`{}`), nil
				}
				panic(method)
			}
			w := httptest.NewRecorder()
			r := httptest.NewRequest("POST", chatPath, strings.NewReader(`{"stream":true}`))
			r.Header.Set("Authorization", "Bearer local")
			var stopped any
			func() {
				defer func() { stopped = recover() }()
				bridge(config{"", "fixture"}, wireProtocol{"openai", chatPath, ""}, "scope", "caller", "Bearer local", host).ServeHTTP(w, r)
			}()
			if closes != 1 || !strings.Contains(w.Body.String(), `"finish_reason":"stop"`) {
				t.Fatalf("lost valid first chunk or close: %d %q", closes, w.Body.String())
			}
			if tc.valid && stopped != nil || !tc.valid && stopped != http.ErrAbortHandler || strings.Contains(w.Body.String(), tc.last) != tc.valid || strings.Contains(w.Body.String(), "data: [DONE]") != tc.valid {
				t.Fatalf("unexpected stream outcome: %v %q", stopped, w.Body.String())
			}
		})
	}
}
