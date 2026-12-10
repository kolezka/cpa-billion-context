package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPrettyJSONRemainsOneSSEDataField(t *testing.T) {
	for _, tc := range []struct{ format, path, payload string }{
		{"openai", chatPath, "{\n  \"choices\": [{\"finish_reason\":\"stop\"}]\n}"},
		{"openai-response", "/v1/responses", "{\r\n  \"type\": \"response.completed\"\r\n}"},
		{"openai-response", "/v1/responses", "event: response.completed\r\ndata: {\"type\":\"response.completed\"}\r\n\r\n"},
		{"openai-response", "/v1/responses", "event: response.completed\rdata: {\"type\":\"response.completed\"}\r\r"},
		{"claude", "/v1/messages", "{\n  \"type\": \"message_stop\"\n}"},
		{"claude", "/v1/messages", string([]byte{0xef, 0xbb, 0xbf}) + "{\n\n  \"type\": \"message_stop\"\n}"},
		{"claude", "/v1/messages", ": heartbeat\n{\n\n  \"type\": \"message_stop\"\n}"},
	} {
		t.Run(tc.format, func(t *testing.T) {
			call := func(method string, _ any) (json.RawMessage, error) {
				switch method {
				case "host.model.execute_stream":
					return json.RawMessage(`{"status_code":200,"stream_id":"id"}`), nil
				case "host.model.stream_read":
					return json.Marshal(map[string]any{"done": true, "payload": []byte(tc.payload)})
				default:
					return json.RawMessage(`{}`), nil
				}
			}
			w := httptest.NewRecorder()
			r := httptest.NewRequest("POST", tc.path, strings.NewReader(`{"stream":true}`))
			r.Header.Set("Authorization", "Bearer test")
			bridge(config{"", "fixture"}, wireProtocol{tc.format, tc.path, ""}, "scope", "caller", "Bearer test", call).ServeHTTP(w, r)
			for _, line := range strings.Split(w.Body.String(), "\n") {
				if data, ok := strings.CutPrefix(line, "data: "); ok {
					if !json.Valid([]byte(data)) {
						t.Fatalf("invalid SSE JSON field %q", data)
					}
					return
				}
			}
			t.Fatal("missing data field")
		})
	}
}
