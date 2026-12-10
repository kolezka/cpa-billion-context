package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestExecutorRequiresJSONResponseObject(t *testing.T) {
	const scope = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	for _, body := range []string{`{"id":"fixture","choices":[]}`, `null`, `[]`, `"ok"`, `false`, `0`, `{`} {
		t.Run(body, func(t *testing.T) {
			hits := 0
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits++
				w.Header().Set("Content-Type", "application/json")
				w.Write([]byte(body))
			}))
			defer s.Close()
			t.Setenv("BILI_CALLER_SCOPE", "")
			t.Setenv("BILI_SIDECAR_URL", "")
			t.Setenv("BILI_SIDECARS_JSON", `{"`+scope+`":"`+s.URL+`"}`)
			if _, e := handleMethod("plugin.register", nil); e != nil {
				t.Fatal(e)
			}
			raw, e := json.Marshal(execRequest{Metadata: map[string]any{"caller_scope": scope}, Model: "bc/fixture", SourceFormat: "openai", OriginalRequest: []byte(`{"model":"bc/fixture","messages":[]}`), CallbackID: "fixture"})
			if e != nil {
				t.Fatal(e)
			}
			result, e := handleMethodWithHost("executor.execute", raw, func(method string, args any) (json.RawMessage, error) {
				if method != "host.http.do" {
					return nil, fmt.Errorf("unexpected callback %s", method)
				}
				response, err := http.Get(args.(map[string]any)["url"].(string))
				if err == nil {
					response.Body.Close()
				}
				return nil, err
			})
			if hits != 1 {
				t.Fatalf("sidecar hits %d", hits)
			}
			if strings.HasPrefix(body, `{"id"`) {
				if e != nil || !json.Valid(result) {
					t.Fatalf("valid response failed: %v", e)
				}
			} else if e == nil || e.Error() != "invalid Bili JSON response" {
				t.Fatalf("expected invalid response error, got %v", e)
			}
		})
	}
}
