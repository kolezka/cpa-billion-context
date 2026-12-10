package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestConnectionLimitStartRetryBoundary(t *testing.T) {
	const limit = `{"error":{"code":"websocket_connection_limit_reached","message":"limit"}}`
	for _, tc := range []struct {
		name, format, stream, message string
		status, calls                 int
	}{
		{"persistent limit stops after retry", "openai-response", "true", limit, 400, 2},
		{"different status", "openai-response", "true", limit, 429, 1},
		{"different code", "openai-response", "true", `{"error":{"code":"bad_input","message":"websocket_connection_limit_reached"}}`, 400, 1},
		{"chat stream", "openai", "true", limit, 400, 1},
		{"synchronous responses", "openai-response", "false", limit, 400, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			host := func(method string, payload any) (json.RawMessage, error) {
				calls++
				return nil, &envelopeError{Message: tc.message, HTTPStatus: tc.status}
			}
			protocol := wireProtocol{format: tc.format, path: "/fixture"}
			r := httptest.NewRequest("POST", protocol.path, strings.NewReader(`{"stream":`+tc.stream+`}`))
			r.Header.Set("Authorization", "Bearer local-token")
			w := httptest.NewRecorder()
			bridge(config{}, protocol, "scope", "caller", "Bearer local-token", host).ServeHTTP(w, r)
			if calls != tc.calls || w.Code != tc.status {
				t.Fatalf("expected %d calls and status %d, got %d and %d", tc.calls, tc.status, calls, w.Code)
			}
		})
	}
}
