package main

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

func TestPanelProtectedReads(t *testing.T) {
	var paths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.RequestURI())
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("browser credentials forwarded")
		}
		if r.URL.Path == "/__bili/status" {
			http.Redirect(w, r, "/unexpected", 302)
			return
		}
		_, _ = w.Write([]byte("test overview"))
	}))
	defer server.Close()
	for _, tc := range []struct {
		method, path, target string
		want                 int
	}{{"GET", "/v0/management" + panelRoute, "/__bili/overview?x=2", 200}, {"GET", "/v0/resource/plugins/bili-executor/ui", "/__bili/overview", 404}, {"PUT", "/v0/management" + panelRoute, "/__bili/overview", 404}, {"GET", "/v0/management" + panelRoute, "/__bili/../admin", 400}, {"GET", "/v0/management" + panelRoute, "https://example.invalid/", 400}, {"GET", "/v0/management" + panelRoute, "/__bili/status", 502}} {
		b, _ := json.Marshal(map[string]any{"Method": tc.method, "Path": tc.path, "Query": url.Values{"target": {tc.target}}, "Headers": http.Header{"Authorization": {"test"}, "Cookie": {"test"}}})
		raw, err := servePanel(b, server.URL)
		var e envelope
		var result struct {
			StatusCode int
			Body       []byte
		}
		if err != nil || json.Unmarshal(raw, &e) != nil || json.Unmarshal(e.Result, &result) != nil || result.StatusCode != tc.want {
			t.Fatalf("%+v: %s %v", tc, raw, err)
		}
		if tc.want == 200 && string(result.Body) != "test overview" {
			t.Fatal("incorrect body")
		}
	}
	if len(paths) != 2 || paths[0] != "/__bili/overview?x=2" || paths[1] != "/__bili/status" {
		t.Fatal(paths)
	}
}

func TestPanelReadReleasesSidecarSocket(t *testing.T) {
	closed := make(chan struct{}, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/__bili/update/state" {
			t.Error("unexpected state request", r.URL.Path)
		}
		_, _ = w.Write([]byte("fixture-state"))
	}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateClosed {
			select {
			case closed <- struct{}{}:
			default:
			}
		}
	}
	server.Start()
	defer server.Close()
	request, err := json.Marshal(map[string]any{"Method": "GET", "Path": "/v0/management" + panelRoute, "Query": url.Values{"target": {"/__bili/update/state"}}})
	if err != nil {
		t.Fatal(err)
	}
	reply, err := servePanel(request, server.URL)
	var e envelope
	var result struct {
		StatusCode int
		Body       []byte
	}
	if err != nil || json.Unmarshal(reply, &e) != nil || json.Unmarshal(e.Result, &result) != nil || result.StatusCode != 200 || string(result.Body) != "fixture-state" {
		t.Fatal("incomplete state response", err)
	}
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("completed panel read retained an idle sidecar socket")
	}
}
