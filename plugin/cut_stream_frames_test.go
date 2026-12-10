package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

// A stream cut after headers must end the way the host ends it for a standalone Bili:
// Chat gets the host error body without [DONE], Responses gets `event: error` numbered by data frames sent.
func TestCutStreamEndsWithHostErrorFrame(t *testing.T) {
	const cut = "upstream stream closed before message_stop"
	for _, tc := range []struct {
		name     string
		protocol wireProtocol
		chunks   []string
		want     string
	}{
		{"chat", wireProtocol{"openai", "/v1/chat/completions", ""},
			[]string{`{"choices":[{"index":0,"delta":{"content":"PARTIAL"}}]}`},
			"data: {\"error\":{\"code\":\"internal_server_error\",\"message\":\"" + cut + "\",\"type\":\"server_error\"}}\n\n"},
		{"gemini", wireProtocol{"gemini", "/v1beta/models/fixture:streamGenerateContent?alt=sse", ""},
			[]string{`{"candidates":[{"content":{"role":"model","parts":[{"text":"PARTIAL"}]}}]}`},
			"event: error\ndata: {\"error\":{\"code\":\"internal_server_error\",\"message\":\"" + cut + "\",\"type\":\"server_error\"}}\n\n"},
		{"responses", wireProtocol{"openai-response", "/v1/responses", ""},
			[]string{"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_local\"}}", "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"PARTIAL\"}"},
			"\nevent: error\ndata: {\"error\":{\"code\":\"internal_server_error\",\"message\":\"" + cut + "\",\"param\":null,\"type\":\"server_error\"},\"sequence_number\":2,\"type\":\"error\"}\n\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reads := 0
			host := func(method string, _ any) (json.RawMessage, error) {
				switch method {
				case "host.model.execute_stream":
					return json.RawMessage(`{"status_code":200,"stream_id":"child"}`), nil
				case "host.model.stream_read":
					reads++
					if reads <= len(tc.chunks) {
						return json.Marshal(map[string]any{"payload": []byte(tc.chunks[reads-1])})
					}
					return json.Marshal(map[string]any{"error": cut, "done": true})
				case "host.model.stream_close":
					return json.RawMessage(`{}`), nil
				}
				t.Fatalf("unexpected %s", method)
				return nil, nil
			}
			w := httptest.NewRecorder()
			r := httptest.NewRequest("POST", tc.protocol.path, strings.NewReader(`{"stream":true}`))
			r.Header.Set("Authorization", "Bearer synthetic-callback")
			var stopped any
			func() {
				defer func() { stopped = recover() }()
				bridge(config{"", "fixture"}, tc.protocol, "scope", "caller", "Bearer synthetic-callback", host).ServeHTTP(w, r)
			}()
			body := w.Body.String()
			if stopped != nil || !strings.HasSuffix(body, tc.want) || strings.Contains(body, "[DONE]") {
				t.Fatalf("stopped=%v body=%q", stopped, body)
			}
		})
	}
	for _, raw := range []string{"token synthetic-callback leaked", "line\nbreak", `{"not":"provider"}`} {
		if chatStreamError(raw, "Bearer synthetic-callback") != nil || responsesStreamError(raw, "Bearer synthetic-callback", 1) != nil {
			t.Fatalf("%q was forwarded", raw)
		}
	}
}
