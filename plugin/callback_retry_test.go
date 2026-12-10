package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCallbackProviderRetryAfter(t *testing.T) {
	for _, message := range []string{"provider unavailable", `{"error":{"message":"busy","type":"rate_limit_error","code":"rate_limit"}}`} {
		callback := bridge(config{"", "fixture"}, wireProtocol{"openai", chatPath, "/bili/"}, "callback", "caller", "Bearer local", func(string, any) (json.RawMessage, error) {
			return nil, &envelopeError{HTTPStatus: 429, RetryAfterSeconds: 13, Message: message}
		})
		req := httptest.NewRequest(http.MethodPost, chatPath, strings.NewReader(`{"messages":[]}`))
		req.Header.Set("Authorization", "Bearer local")
		out := httptest.NewRecorder()
		callback.ServeHTTP(out, req)
		if out.Code != 429 || out.Header().Get("Retry-After") != "13" {
			t.Fatalf("callback status=%d Retry-After=%q", out.Code, out.Header().Get("Retry-After"))
		}
	}
}
