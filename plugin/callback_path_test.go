package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCallbackRequiresExactRequestTarget(t *testing.T) {
	for _, target := range []string{chatPath, chatPath + "?", chatPath + "?x=1", "/v1/chat/%63ompletions"} {
		t.Run(target, func(t *testing.T) {
			calls := 0
			host := func(_ string, _ any) (json.RawMessage, error) {
				calls++
				return json.Marshal(map[string]any{"status_code": 200, "body": []byte(`{"choices":[]}`)})
			}
			w := httptest.NewRecorder()
			r := httptest.NewRequest("POST", target, strings.NewReader(`{"messages":[]}`))
			r.Header.Set("Authorization", "Bearer fixture")
			bridge(config{"", "fixture"}, wireProtocol{"openai", chatPath, ""}, "scope", "caller", "Bearer fixture", host).ServeHTTP(w, r)
			if target == chatPath {
				if w.Code != 200 || calls != 1 {
					t.Fatalf("valid callback: status %d, calls %d", w.Code, calls)
				}
			} else if w.Code != 404 || calls != 0 {
				t.Fatalf("noncanonical target: status %d, calls %d", w.Code, calls)
			}
		})
	}
}
