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

func TestTurnScopesTwoCallbacks(t *testing.T) {
	var calls int
	var callback, bearer string
	host := func(method string, payload any) (json.RawMessage, error) {
		if method != "host.model.execute" {
			t.Errorf("method %s", method)
		}
		wire, _ := json.Marshal(payload)
		var metadata map[string]any
		if json.Unmarshal(wire, &metadata) != nil || metadata["caller_scope"] != "trusted-fixture" {
			t.Error("nested callback did not retain authenticated caller scope")
		}
		req := payload.(nestedRequest)
		if len(req.Headers) != 1 || req.Headers.Get("Content-Type") != "application/json" {
			t.Error("unexpected headers sent to nested host model")
		}
		if req.Model != "fixture" || req.CallbackID != "scope" || !strings.Contains(string(req.Body), `"model":"fixture"`) {
			t.Errorf("unexpected nested request: %+v", req)
		}
		calls++
		return json.Marshal(map[string]any{"status_code": 200, "body": []byte(`{"choices":[]}`)})
	}
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if string(raw) != `{"model":"fixture","messages":[]}` {
			t.Errorf("lost original: %q", raw)
		}
		for name, want := range map[string]string{"X-Conversation-Id": "fixture-codebuddy-session", "X-Bili-Msg-Ids": "msg_A1,msg_B2", "X-Bili-Plugin-Instructions-Mutable": "1", "X-Bili-Plugin-Agent": "title", "X-Bili-Plugin-Purpose": "session-title", "X-Bili-Plugin-Compression": "proxy"} {
			if got := r.Header.Get(name); got != want {
				t.Errorf("sidecar %s = %q, want %q", name, got, want)
			}
		}
		// Loopback is the sidecar's management trust boundary, not proof of the frontend caller's origin.
		for _, name := range []string{"X-Bili-Plugin-Turn", "X-Bili-Turn-Id", "X-Bili-Plugin-Bypass", "Cookie"} {
			if r.Header.Get(name) != "" {
				t.Errorf("forwarded non-allowlisted header %s", name)
			}
		}
		if got := r.Header.Get("Authorization"); got != "Bearer caller" {
			t.Errorf("sidecar credential %q, want the client's own credential", got)
		}
		bearer = r.Header.Get(turnHeader)
		if len(bearer) != 64 {
			t.Error("missing fresh turn nonce")
		}
		callback = strings.TrimPrefix(r.URL.Path, "/bili/")
		for _, key := range []string{"caller", bearer, bearer} {
			req, _ := http.NewRequest("POST", callback, strings.NewReader(`{"model":"untrusted","messages":[]}`))
			req.Header.Set(turnHeader, key)
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Error(err)
				return
			}
			res.Body.Close()
			if key == bearer && res.StatusCode != 200 || key != bearer && res.StatusCode != 401 {
				t.Errorf("status %d", res.StatusCode)
			}
		}
		io.WriteString(w, `{"choices":[]}`)
	}))
	defer sidecar.Close()
	req := execRequest{Metadata: map[string]any{"caller_scope": "trusted-fixture"}, Headers: http.Header{"X-Conversation-Id": {"fixture-codebuddy-session"}, "Caller_scope": {"untrusted-fixture"}, "X-Bili-Plugin-Turn": {"1"}, "X-Bili-Turn-Id": {"fixture-turn"}, "X-Bili-Plugin-Bypass": {"1"}, "Cookie": {"fixture=local"}, "Authorization": {"Bearer caller"}, "X-Bili-Msg-Ids": {"msg_A1,msg_B2"}, "X-Bili-Plugin-Instructions-Mutable": {"1"}, "X-Bili-Plugin-Agent": {"title"}, "X-Bili-Plugin-Purpose": {"session-title"}, "X-Bili-Plugin-Compression": {"proxy"}}, Model: "bc/fixture", SourceFormat: "openai", OriginalRequest: []byte(`{"model":"bc/fixture","messages":[]}`), Payload: []byte(`{}`), CallbackID: "scope"}
	err := runTurn(context.Background(), config{sidecar.URL, "fixture"}, req, host, func(r *http.Response) error { _, err := io.Copy(io.Discard, r.Body); return err })
	if err != nil || calls != 2 {
		t.Fatalf("nested calls %d, err %v", calls, err)
	}
	late, _ := http.NewRequest("POST", callback, strings.NewReader(`{}`))
	late.Header.Set(turnHeader, bearer)
	if res, err := http.DefaultClient.Do(late); err != nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatal("turn capability survived return")
	} else {
		res.Body.Close()
	}
}
