package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestOpenAICallbackStreamModes(t *testing.T) {
	for _, protocol := range []wireProtocol{{"openai", chatPath, ""}, {"openai-response", "/v1/responses", ""}} {
		t.Run(protocol.format, func(t *testing.T) { testCallbackStreamModes(t, protocol) })
	}
}

func testCallbackStreamModes(t *testing.T, protocol wireProtocol) {
	for _, tc := range []struct {
		body string
		want int
	}{{`{}`, 200}, {`{"stream":false}`, 200}, {`{"stream":null}`, 200}, {`{"stream":"false"}`, 400}} {
		t.Run(tc.body, func(t *testing.T) {
			calls := 0
			h := bridge(config{"", "fixture"}, protocol, "scope", "caller", "Bearer fixture", func(method string, _ any) (json.RawMessage, error) {
				calls++
				if method != "host.model.execute" {
					t.Fatalf("unexpected method %s", method)
				}
				return json.Marshal(map[string]any{"status_code": 200, "body": []byte(`{"id":"control"}`)})
			})
			w := httptest.NewRecorder()
			r := httptest.NewRequest("POST", protocol.path, strings.NewReader(tc.body))
			r.Header.Set("Authorization", "Bearer fixture")
			h.ServeHTTP(w, r)
			if w.Code != tc.want {
				t.Fatalf("status %d body %q calls %d", w.Code, w.Body.String(), calls)
			}
			if tc.want == 200 && (calls != 1 || w.Body.String() != `{"id":"control"}`) || tc.want == 400 && (calls != 0 || strings.TrimSpace(w.Body.String()) != "invalid stream mode") {
				t.Fatalf("calls %d body %q", calls, w.Body.String())
			}
		})
	}
}
