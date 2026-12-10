package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSplitResponsesEventName(t *testing.T) {
	for _, name := range []string{"response.completed", "response.failed", "combined-comment", "initial-bom", "multiline-data", "leading-comment", "split-after-comment"} {
		t.Run(name, func(t *testing.T) {
			parts := []string{"event: " + name, ": keepalive\r\n", `data: {"type":"response.completed"}`}
			if name == "combined-comment" {
				parts = []string{"event: response.completed\r\n: keepalive\r\ndata: {\"type\":\"response.completed\"}\r\n\r\n"}
			}
			if name == "leading-comment" {
				parts = []string{": keepalive\r\n: second\r\nevent: response.completed\r\ndata: {\"type\":\"response.completed\"}\r\n\r\n"}
			}
			if name == "split-after-comment" {
				parts = []string{"event: response.completed\r\n: keepalive\r\n", `data: {"type":"response.completed"}`}
			}
			if name == "initial-bom" {
				parts = []string{"\uFEFF" + `data: {"type":"response.completed"}`}
			}
			if name == "multiline-data" {
				parts = []string{"event: response.completed\r\ndata: {\r\ndata:   \"type\": \"response.completed\"\r\ndata: }\r\n\r\n"}
			}
			closes := 0
			host := func(method string, _ any) (json.RawMessage, error) {
				switch method {
				case "host.model.execute_stream":
					return json.RawMessage(`{"status_code":200,"stream_id":"child"}`), nil
				case "host.model.stream_read":
					p := parts[0]
					parts = parts[1:]
					return json.Marshal(map[string]any{"payload": []byte(p), "done": len(parts) == 0})
				case "host.model.stream_close":
					closes++
					return json.RawMessage(`{}`), nil
				}
				t.Fatalf("unexpected method %s", method)
				return nil, nil
			}
			w := httptest.NewRecorder()
			r := httptest.NewRequest("POST", "/v1/responses", strings.NewReader(`{"stream":true}`))
			r.Header.Set("Authorization", "Bearer local")
			var stopped any
			func() {
				defer func() { stopped = recover() }()
				bridge(config{"", "fixture"}, wireProtocol{"openai-response", "/v1/responses", ""}, "scope", "caller", "Bearer local", host).ServeHTTP(w, r)
			}()
			if closes != 1 {
				t.Fatalf("stream closed %d times", closes)
			}
			if name != "response.failed" {
				if stopped != nil || !strings.Contains(w.Body.String(), "event: response.completed") {
					t.Fatalf("valid split event lost: %v %q", stopped, w.Body.String())
				}
			} else if stopped != http.ErrAbortHandler || w.Body.Len() != 0 {
				t.Fatalf("mismatched split event was not rejected: %v %q", stopped, w.Body.String())
			}
		})
	}
}
