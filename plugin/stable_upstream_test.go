package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// Bili keys session files and model policy on the upstream origin and rotation accounting on the
// credential it sees. The origin must stay constant; the plugin cannot know the provider account the
// host picks, so it must present no credential at all rather than a fresh or a fabricated stable one.
func TestTurnsShareStableLogicalUpstream(t *testing.T) {
	var mu sync.Mutex
	var origins, bearers, nonces []string
	scopes := map[string]int{}
	host := func(method string, payload any) (json.RawMessage, error) {
		mu.Lock()
		scopes[payload.(nestedRequest).CallerScope]++
		mu.Unlock()
		return json.Marshal(map[string]any{"status_code": 200, "body": []byte(`{"choices":[]}`)})
	}
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		target := strings.TrimPrefix(r.URL.Path, "/bili/")
		origin := strings.TrimSuffix(target, chatPath)
		bearer, nonce := r.Header.Get("Authorization")+r.Header.Get("X-Api-Key")+r.Header.Get("Api-Key")+r.Header.Get("X-Goog-Api-Key"), r.Header.Get(turnHeader)
		mu.Lock()
		prior := append([]string(nil), nonces...)
		origins, bearers, nonces = append(origins, origin), append(bearers, bearer), append(nonces, nonce)
		mu.Unlock()
		post := func(n string) int {
			req, _ := http.NewRequest("POST", target, strings.NewReader(`{"model":"x","messages":[]}`))
			if n != "" {
				req.Header.Set(turnHeader, n)
			}
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Error(err)
				return 0
			}
			res.Body.Close()
			return res.StatusCode
		}
		for _, stale := range prior {
			if code := post(stale); code == 200 {
				t.Error("an ended turn's nonce still reached the host")
			}
		}
		if code := post(""); code == 200 {
			t.Error("callback accepted without a turn nonce")
		}
		if code := post(nonce); code != 200 {
			t.Errorf("own nonce status %d", code)
		}
		io.WriteString(w, `{"choices":[]}`)
	}))
	defer sidecar.Close()
	for _, scope := range []string{"caller-a", "caller-b", "caller-a"} {
		req := execRequest{Metadata: map[string]any{"caller_scope": scope}, Headers: http.Header{"Authorization": {"Bearer key-" + scope}}, Model: "bc/fixture", SourceFormat: "openai",
			OriginalRequest: []byte(`{"model":"bc/fixture","messages":[]}`), Payload: []byte(`{}`), CallbackID: "cb-" + scope}
		if err := runTurn(context.Background(), config{sidecar.URL, "fixture"}, req, host, func(r *http.Response) error { _, err := io.Copy(io.Discard, r.Body); return err }); err != nil {
			t.Fatal(err)
		}
	}
	if len(origins) != 3 || origins[0] != origins[1] || origins[1] != origins[2] {
		t.Fatalf("logical upstream changed between turns: %q", origins)
	}
	// Bili fingerprints the credential like standalone: one stable value per caller, distinct between callers.
	if bearers[0] != "Bearer key-caller-a" || bearers[0] != bearers[2] || bearers[1] != "Bearer key-caller-b" {
		t.Fatalf("sidecar credentials %q", bearers)
	}
	if nonces[0] == "" || nonces[0] == nonces[1] || nonces[1] == nonces[2] || nonces[0] == nonces[2] {
		t.Fatalf("turn nonces not unique: %q", nonces)
	}
	if scopes["caller-a"] != 2 || scopes["caller-b"] != 1 || len(scopes) != 2 {
		t.Fatalf("caller scope binding %v", scopes)
	}
}
