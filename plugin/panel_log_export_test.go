package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAuthenticatedLogDownloadPages(t *testing.T) {
	rows := bytes.Repeat([]byte("fixture: 日本語\n"), 650000)
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if r.URL.Path != "/__bili/logs" || r.URL.Query().Get("raw") != "1" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected log request")
		}
		w.Header().Set("x-bili-log-incomplete", "2")
		if r.URL.Query().Get("q") != "empty" {
			_, _ = w.Write(rows)
		}
	}))
	defer srv.Close()
	for _, tc := range []struct {
		query string
		want  []byte
	}{{"raw=1&all=1", rows}, {"raw=1&q=empty&lines=2000", nil}} {
		target := "/__bili/panel-log-export?" + tc.query
		status, _ := panelLogRead(t, srv.URL, target, "/v0/resource/plugins/bili-executor/ui")
		if status != 404 {
			t.Fatal(status)
		}
		var got []byte
		var spent string
		pages := 0
		for {
			status, b := panelLogRead(t, srv.URL, target)
			if status != 200 {
				t.Fatalf("page %d got HTTP %d", pages, status)
			}
			var page struct {
				Data       []byte `json:"data"`
				Next       string `json:"next"`
				Incomplete int    `json:"incomplete"`
			}
			if err := json.Unmarshal([]byte(b), &page); err != nil {
				t.Fatal(err)
			}
			if page.Incomplete != 2 || len(page.Data) > 512*1024 {
				t.Fatal("invalid log page")
			}
			got = append(got, page.Data...)
			pages++
			if page.Next == "" {
				break
			}
			target = "/__bili/panel-log-export?cursor=" + page.Next
			if spent != "" {
				s, _ := panelLogRead(t, srv.URL, spent)
				if s != 410 {
					t.Fatal("cursor replay accepted", s)
				}
			}
			spent = target
			if pages > 150 {
				t.Fatal("cursor did not terminate")
			}
		}
		if !bytes.Equal(got, tc.want) {
			t.Fatal("saved log bytes differ")
		}
		if len(tc.want) > 0 && pages < 2 {
			t.Fatal("fixture did not cross a page boundary")
		}
	}
	if hits != 2 {
		t.Fatal("one upstream request required per export", hits)
	}
}
func panelLogRead(t *testing.T, origin, target string, route ...string) (int, string) {
	t.Helper()
	path := panelPath
	if len(route) > 0 {
		path = route[0]
	}
	raw, _ := json.Marshal(map[string]any{"Method": "GET", "Path": path, "Query": map[string][]string{"target": {target}}})
	b, e := servePanel(raw, origin)
	if e != nil {
		t.Fatal(e)
	}
	var env envelope
	var v struct {
		StatusCode int
		Body       []byte
	}
	if json.Unmarshal(b, &env) != nil || json.Unmarshal(env.Result, &v) != nil {
		t.Fatal("missing envelope")
	}
	return v.StatusCode, string(v.Body)
}

func TestLogDownloadRejectsTruncatedGeneration(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "100")
		_, _ = w.Write([]byte("short"))
	}))
	defer srv.Close()
	status, _ := panelLogRead(t, srv.URL, "/__bili/panel-log-export?raw=1&all=1")
	if status != 502 {
		t.Fatalf("partial log was returned as complete, status %d", status)
	}
}
