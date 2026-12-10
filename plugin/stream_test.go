package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBridgeCompletionNeedsHostFinish(t *testing.T) {
	for _, test := range []struct {
		name, payload string
		success       bool
	}{{"complete", `{"choices":[{"finish_reason":"stop"}]}`, true}, {"truncated", `{"choices":[{"delta":{"content":"partial"}}]}`, false}, {"one of two choices truncated", `{"choices":[{"index":0,"finish_reason":"stop"},{"index":1,"delta":{"content":"partial"}}]}`, false}, {"both choices complete", `{"choices":[{"index":0,"finish_reason":"stop"},{"index":1,"finish_reason":"length"}]}`, true}} {
		t.Run(test.name, func(t *testing.T) {
			reads, closes := 0, 0
			host := func(method string, req any) (json.RawMessage, error) {
				switch method {
				case "host.model.execute_stream":
					return json.RawMessage(`{"status_code":200,"stream_id":"child"}`), nil
				case "host.model.stream_read":
					reads++
					if reads == 1 {
						return json.Marshal(map[string]any{"payload": []byte(test.payload)})
					}
					return json.RawMessage(`{"done":true}`), nil
				case "host.model.stream_close":
					closes++
					return json.RawMessage(`{}`), nil
				}
				t.Fatalf("unexpected %s", method)
				return nil, nil
			}
			handler := bridge(config{"http://127.0.0.1:8080", "fixture"}, wireProtocol{"openai", chatPath, "/bili/"}, "scope", "caller", "Bearer ephemeral", host)
			req := httptest.NewRequest("POST", chatPath, strings.NewReader(`{"stream":true}`))
			req.Header.Set("Authorization", "Bearer ephemeral")
			w := httptest.NewRecorder()
			func() {
				defer func() {
					if v := recover(); (test.success && v != nil) || (!test.success && v != http.ErrAbortHandler) {
						t.Fatalf("success=%t, stream outcome=%v", test.success, v)
					}
				}()
				handler.ServeHTTP(w, req)
			}()
			if closes != 1 || reads != 2 || !strings.Contains(w.Body.String(), "data: "+test.payload+"\n\n") || strings.Contains(w.Body.String(), "data: [DONE]") != test.success {
				t.Fatalf("reads=%d closes=%d response=%q", reads, closes, w.Body.String())
			}
		})
	}
}
func TestResponsesCallbackUsesNegotiatedProtocol(t *testing.T) {
	protocol, err := turnProtocol(execRequest{Model: "bc/fixture", SourceFormat: "openai-response", OriginalRequest: []byte(`{"model":"bc/fixture","input":"hi"}`)})
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	callback := func(method string, input any) (json.RawMessage, error) {
		calls++
		req := input.(nestedRequest)
		if method != "host.model.execute" || req.Entry != "openai-response" || req.Exit != "openai-response" {
			t.Fatalf("wrong callback: %s %s %s", method, req.Entry, req.Exit)
		}
		return json.Marshal(map[string]any{"status_code": 200, "body": []byte(`{"id":"resp_fixture"}`)})
	}
	handler := bridge(config{"http://127.0.0.1:8080", "fixture"}, protocol, "scope", "caller", "Bearer ephemeral", callback)
	for _, path := range []string{chatPath, "/v1/responses"} {
		req := httptest.NewRequest("POST", path, strings.NewReader(`{"input":"hi"}`))
		req.Header.Set("Authorization", "Bearer ephemeral")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if path == chatPath && (w.Code != 404 || calls != 0) {
			t.Fatal("accepted wrong callback route")
		}
		if path != chatPath && (w.Code != 200 || calls != 1 || w.Body.String() != `{"id":"resp_fixture"}`) {
			t.Fatalf("wrong callback response: %d %s", w.Code, w.Body.String())
		}
	}
}
func TestConfigRejectsPublicAndRecursiveTargets(t *testing.T) {
	for _, c := range []config{{"http://example.com:123", "fixture"}, {"http://127.0.0.1:123/bili", "fixture"}} {
		if c.validate() == nil {
			t.Errorf("accepted %+v", c)
		}
	}
}
