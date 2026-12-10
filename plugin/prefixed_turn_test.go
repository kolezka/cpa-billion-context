package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPrefixedTurnDelegatesUnderlyingModelToHostRouter(t *testing.T) {
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		callback, err := http.NewRequest(http.MethodPost, strings.TrimPrefix(r.URL.Path, "/bili/"), r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		callback.Header.Set(turnHeader, r.Header.Get(turnHeader))
		res, err := http.DefaultClient.Do(callback)
		if err != nil {
			t.Error(err)
			return
		}
		defer res.Body.Close()
		w.WriteHeader(res.StatusCode)
		io.Copy(w, res.Body)
	}))
	defer sidecar.Close()
	for _, target := range []string{"opus-5.5", "gpt-fixture"} {
		t.Run(target, func(t *testing.T) {
			id := "bc/" + target
			req := execRequest{Model: id, SourceFormat: "openai", CallbackID: "fixture", OriginalRequest: []byte(`{"model":"` + id + `","messages":[]}`)}
			calls := 0
			call := func(method string, payload any) (json.RawMessage, error) {
				calls++
				nested := payload.(nestedRequest)
				var body struct{ Model string }
				if err := json.Unmarshal(nested.Body, &body); err != nil {
					t.Error(err)
				}
				if method != "host.model.execute" || nested.Model != target || body.Model != target {
					t.Errorf("incorrect dispatch: method=%s model=%s body.model=%s", method, nested.Model, body.Model)
				}
				return json.Marshal(map[string]any{"status_code": 200, "body": []byte(`{"choices":[]}`)})
			}
			err := runTurn(context.Background(), config{Sidecar: sidecar.URL}, req, call, func(r *http.Response) error { _, err := io.Copy(io.Discard, r.Body); return err })
			if err != nil || calls != 1 {
				t.Fatalf("calls=%d err=%v", calls, err)
			}
		})
	}
}
