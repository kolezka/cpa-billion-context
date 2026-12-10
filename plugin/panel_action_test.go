package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

type panelHit struct{ method, uri, body string }

func panelUpstream(t *testing.T) (*httptest.Server, *[]panelHit) {
	t.Helper()
	var hits []panelHit
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		hits = append(hits, panelHit{r.Method, r.URL.RequestURI(), string(b)})
		for _, h := range []string{"Authorization", "Cookie", "Origin", "X-Management-Key"} {
			if r.Header.Get(h) != "" {
				t.Errorf("forwarded %s to Bili", h)
			}
		}
		if strings.Contains(r.URL.RawQuery, "redirect") {
			http.Redirect(w, r, "/elsewhere", http.StatusFound)
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(server.Close)
	return server, &hits
}

func panelCall(t *testing.T, origin, method, path string, body []byte) (int, string) {
	t.Helper()
	b, _ := json.Marshal(map[string]any{"Method": method, "Path": path, "Body": body, "Headers": http.Header{"Authorization": {"Bearer test"}, "Cookie": {"test"}, "Origin": {"https://host.example"}}})
	raw, err := servePanel(b, origin)
	var e envelope
	var result struct {
		StatusCode int
		Body       []byte
	}
	if err != nil || json.Unmarshal(raw, &e) != nil || json.Unmarshal(e.Result, &result) != nil {
		t.Fatalf("%s %s: %s %v", method, path, raw, err)
	}
	return result.StatusCode, string(result.Body)
}

func panelAction(method, target string, body any) []byte {
	a := map[string]any{"method": method, "target": target, "body": body}
	b, _ := json.Marshal(a)
	return b
}

const panelPath = "/v0/management" + panelRoute

func TestPanelActionsAllowlisted(t *testing.T) {
	server, hits := panelUpstream(t)
	for _, tc := range []struct{ method, target, body, sent string }{
		{"PUT", "/__bili/config", `{"passthrough":null}`, `{"passthrough":null}`},
		{"PUT", "/__bili/config", `{"passthrough":true}`, `{"passthrough":true}`},
		{"PUT", "/__bili/config", `{"billing":null}`, `{"billing":null}`},
		{"PUT", "/__bili/config", `{"billing":{"prices":{"claude-x":{"input":3,"output":15,"cacheRead":0.3}}}}`, `{"billing":{"prices":{"claude-x":{"input":3,"output":15,"cacheRead":0.3}}}}`},
		{"POST", "/__bili/notices/dismiss", `{"id":"code-trim"}`, `{"id":"code-trim"}`},
		{"POST", "/__bili/host-plugins/dismiss", `{"id":"json-fold"}`, `{"id":"json-fold"}`},
		{"POST", "/__bili/storage/split-brain/ack", `{"sessionId":"ses_01-A"}`, `{"sessionId":"ses_01-A"}`},
		{"POST", "/__bili/conflicts/clear?session=ses_01", "", ""},
		// Persona and dispatch-lane ids from the production bundle (sha256 49df1d22): `${rawId}|sub:...`.
		{"POST", "/__bili/storage/split-brain/ack", `{"sessionId":"agent:main:main|sub:3f9a0c1d2e4b5a6f:t:0123456789ab"}`, `{"sessionId":"agent:main:main|sub:3f9a0c1d2e4b5a6f:t:0123456789ab"}`},
		{"POST", "/__bili/storage/split-brain/ack", `{"sessionId":"9b2e6f0a-1c3d-4e5f-8a7b-6c5d4e3f2a1b|sub:task:a1b2c3d4"}`, `{"sessionId":"9b2e6f0a-1c3d-4e5f-8a7b-6c5d4e3f2a1b|sub:task:a1b2c3d4"}`},
		{"POST", "/__bili/conflicts/clear?session=" + url.QueryEscape("agent:main:main|sub:3f9a0c1d2e4b5a6f:t:0123456789ab"), "", ""},
		{"POST", "/__bili/conflicts/clear?session=" + url.QueryEscape("ses/x|sub:aux"), "", ""},
		// A slash or dot segment stays inside the encoded query value, never in the path.
		{"POST", "/__bili/conflicts/clear?session=..%2Fx", "", ""},
		{"PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":0.5,"output":0,"cacheRead":0,"cacheWrite":0}}}}`, `{"billing":{"prices":{"m":{"input":0.5,"output":0,"cacheRead":0,"cacheWrite":0}}}}`},
	} {
		var body any
		if tc.body != "" {
			body = tc.body
		}
		*hits = nil
		status, got := panelCall(t, server.URL, "POST", panelPath, panelAction(tc.method, tc.target, body))
		if status != 200 || got != `{"ok":true}` {
			t.Fatalf("%+v: %d %s", tc, status, got)
		}
		if len(*hits) != 1 || (*hits)[0] != (panelHit{tc.method, tc.target, tc.sent}) {
			t.Fatalf("%+v: upstream saw %+v", tc, *hits)
		}
	}
}

func TestPanelActionsDenied(t *testing.T) {
	server, hits := panelUpstream(t)
	for _, tc := range []struct {
		name, method, target string
		body                 any
		want                 int
	}{
		{"raw config file", "PUT", "/__bili/config", `{"file":"{}"}`, 403},
		{"upstream proxy", "PUT", "/__bili/config", `{"upstreamProxy":"http://evil.invalid","upstreamProxyMode":"always"}`, 403},
		{"mixed keys", "PUT", "/__bili/config", `{"passthrough":true,"providers":{}}`, 403},
		{"providers", "PUT", "/__bili/config", `{"providers":{}}`, 403},
		{"empty config", "PUT", "/__bili/config", `{}`, 403},
		{"pack write", "PUT", "/__bili/packs/user/mine", `{"json":"{}"}`, 403},
		{"pack delete", "DELETE", "/__bili/packs/user/mine", nil, 403},
		{"credential", "PUT", "/__bili/external-summary/credential", `{"name":"x","key":"y"}`, 403},
		{"update install", "POST", "/__bili/update/install", `{"version":"9.9.9"}`, 403},
		{"update check", "POST", "/__bili/update/check", `{}`, 403},
		{"global conflict clear", "POST", "/__bili/conflicts/clear", nil, 403},
		{"upstream test", "POST", "/__bili/upstream/test", nil, 403},
		{"shutdown", "POST", "/__bili/shutdown", nil, 403},
		{"patch", "PATCH", "/__bili/config", `{"passthrough":null}`, 403},
		{"get via action", "GET", "/__bili/config", nil, 403},
		{"wrong method for config", "POST", "/__bili/config", `{"passthrough":null}`, 403},
		{"absolute target", "PUT", "http://127.0.0.1:1/__bili/config", `{"passthrough":null}`, 400},
		{"protocol relative", "PUT", "//evil.invalid/__bili/config", `{"passthrough":null}`, 400},
		{"dot segments", "POST", "/__bili/x/../notices/dismiss", `{"id":"a"}`, 400},
		{"encoded path", "POST", "/__bili/notices%2Fdismiss", `{"id":"a"}`, 400},
		{"fragment", "POST", "/__bili/notices/dismiss#x", `{"id":"a"}`, 400},
		{"query on fixed path", "PUT", "/__bili/config?x=1", `{"passthrough":null}`, 400},
		{"passthrough string", "PUT", "/__bili/config", `{"passthrough":"yes"}`, 400},
		{"price extra field", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":1,"url":"x"}}}}`, 400},
		{"price negative", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":-1}}}}`, 400},
		{"price missing input", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"output":1}}}}`, 400},
		{"billing extra field", "PUT", "/__bili/config", `{"billing":{"prices":{},"path":"/etc"}}`, 400},
		{"duplicate key", "PUT", "/__bili/config", `{"passthrough":null,"passthrough":null}`, 400},
		{"trailing data", "PUT", "/__bili/config", `{"passthrough":null}{"file":"x"}`, 400},
		{"missing body", "PUT", "/__bili/config", nil, 400},
		{"dismiss extra key", "POST", "/__bili/notices/dismiss", `{"id":"a","url":"x"}`, 400},
		{"dismiss bad id", "POST", "/__bili/notices/dismiss", `{"id":"../x"}`, 400},
		{"ack control char session", "POST", "/__bili/storage/split-brain/ack", `{"sessionId":"a\nb"}`, 400},
		{"ack empty session", "POST", "/__bili/storage/split-brain/ack", `{"sessionId":""}`, 400},
		{"ack long session", "POST", "/__bili/storage/split-brain/ack", `{"sessionId":"` + strings.Repeat("a", 513) + `"}`, 400},
		{"ack non-ascii session", "POST", "/__bili/storage/split-brain/ack", `{"sessionId":"a\u00e9"}`, 400},
		{"clear control char session", "POST", "/__bili/conflicts/clear?session=a%0Ab", nil, 400},
		{"clear empty session", "POST", "/__bili/conflicts/clear?session=", nil, 400},
		{"price null output", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":1,"output":null}}}}`, 400},
		{"price null cacheRead", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":1,"cacheRead":null}}}}`, 400},
		{"price null cacheWrite", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":1,"cacheWrite":null}}}}`, 400},
		{"price null input", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":null}}}}`, 400},
		{"price zero input", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":0}}}}`, 400},
		{"clear extra query", "POST", "/__bili/conflicts/clear?session=a&all=1", nil, 400},
		{"clear with body", "POST", "/__bili/conflicts/clear?session=a", `{}`, 400},
		{"body not string", "PUT", "/__bili/config", map[string]any{"passthrough": nil}, 400},
		{"case folded prices", "PUT", "/__bili/config", `{"billing":{"Prices":{"m":{"input":1}}}}`, 400},
		{"case folded input", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"Input":1}}}}`, 400},
		{"input alias duplicate", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":1,"Input":2}}}}`, 400},
		{"prices alias duplicate", "PUT", "/__bili/config", `{"billing":{"prices":{},"Prices":{"m":{"input":1}}}}`, 400},
		{"price as string", "PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":"1"}}}}`, 400},
		{"case folded passthrough", "PUT", "/__bili/config", `{"Passthrough":true}`, 403},
	} {
		*hits = nil
		status, got := panelCall(t, server.URL, "POST", panelPath, panelAction(tc.method, tc.target, tc.body))
		var msg struct{ Error string }
		if status != tc.want || json.Unmarshal([]byte(got), &msg) != nil || msg.Error == "" {
			t.Errorf("%s: %d %s", tc.name, status, got)
		}
		if len(*hits) != 0 {
			t.Errorf("%s: reached Bili %+v", tc.name, *hits)
		}
	}
	if _, got := panelCall(t, server.URL, "POST", panelPath, panelAction("PUT", "/__bili/update/install", `{}`)); !strings.Contains(got, "registered Bili dashboard action") || strings.Contains(got, "local Bili UI") {
		t.Fatalf("unsupported action lacks an explanation: %s", got)
	}
}

func TestPanelActionEnvelopeLimits(t *testing.T) {
	server, hits := panelUpstream(t)
	for _, env := range []string{
		`{"method":"PUT","target":"/__bili/config","body":"{\"passthrough\":null}","url":"http://evil.invalid"}`,
		`{"method":"PUT","method":"POST","target":"/__bili/notices/dismiss","body":"{\"id\":\"a\"}"}`,
		`{"method":"POST","target":"/__bili/update/install","target":"/__bili/notices/dismiss","body":"{\"id\":\"a\"}"}`,
		`{"Method":"POST","target":"/__bili/notices/dismiss","body":"{\"id\":\"a\"}"}`,
		`{"method":"PUT","Method":"POST","target":"/__bili/notices/dismiss","body":"{\"id\":\"a\"}"}`,
		`{"method":"POST","TARGET":"/__bili/notices/dismiss","body":"{\"id\":\"a\"}"}`,
		`{"method":"POST","target":"/__bili/notices/dismiss","Body":"{\"id\":\"a\"}"}`,
		`{"target":"/__bili/notices/dismiss","body":"{\"id\":\"a\"}"}`,
		`{"method":"POST","target":"/__bili/notices/dismiss","body":"{\"id\":\"a\"}"} {}`,
	} {
		status, got := panelCall(t, server.URL, "POST", panelPath, []byte(env))
		if status != 400 || !strings.Contains(got, `"error"`) {
			t.Errorf("envelope %s: %d %s", env, status, got)
		}
	}
	huge := panelAction("PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":1}}}}`+strings.Repeat(" ", 64<<10))
	if status, _ := panelCall(t, server.URL, "POST", panelPath, huge); status != 413 {
		t.Fatalf("oversized action: %d", status)
	}
	if status, _ := panelCall(t, server.URL, "POST", panelPath, []byte(`{"method":"POST","target":"/__bili/conflicts/clear"}`)); status != 403 {
		t.Fatalf("omitted body: %d", status)
	}
	for _, path := range []string{"/v0/resource/plugins/bili-executor/ui", "/v0/management/plugins/bili-executor/other"} {
		if status, _ := panelCall(t, server.URL, "POST", path, panelAction("PUT", "/__bili/config", `{"passthrough":null}`)); status != 404 {
			t.Fatalf("%s: %d", path, status)
		}
	}
	for _, method := range []string{"PUT", "DELETE", "PATCH"} {
		if status, _ := panelCall(t, server.URL, method, panelPath, panelAction("PUT", "/__bili/config", `{"passthrough":null}`)); status != 404 {
			t.Fatalf("host method %s: %d", method, status)
		}
	}
	if status, _ := panelCall(t, server.URL, "POST", panelPath, panelAction("POST", "/__bili/conflicts/clear?session=redirect", nil)); status != 502 {
		t.Fatalf("redirect: %d", status)
	}
	if len(*hits) != 1 {
		t.Fatalf("only the redirect probe may reach Bili: %+v", *hits)
	}
}

func TestPanelRoutesStayProtected(t *testing.T) {
	b, err := handleMethod("management.register", nil)
	var e envelope
	var reg struct {
		Resources []map[string]string
		Routes    []map[string]string
	}
	if err != nil || json.Unmarshal(b, &e) != nil || json.Unmarshal(e.Result, &reg) != nil {
		t.Fatalf("%s %v", b, err)
	}
	if len(reg.Resources) != 1 || reg.Resources[0]["Path"] != "/ui" || reg.Resources[0]["Method"] != "" {
		t.Fatalf("resources: %+v", reg.Resources)
	}
	want := map[string]bool{"GET " + panelRoute: true, "POST " + panelRoute: true}
	for _, r := range reg.Routes {
		if r["Menu"] != "" || !want[r["Method"]+" "+r["Path"]] {
			t.Fatalf("route: %+v", r)
		}
		delete(want, r["Method"]+" "+r["Path"])
	}
	if len(want) != 0 || len(reg.Routes) != 2 {
		t.Fatalf("routes: %+v", reg.Routes)
	}
}

func TestPanelSessionReads(t *testing.T) {
	var seen []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.RequestURI)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(server.Close)
	read := func(target string) int {
		b, _ := json.Marshal(map[string]any{"Method": "GET", "Path": panelPath, "Query": url.Values{"target": {target}}})
		raw, err := servePanel(b, server.URL)
		var e envelope
		var result struct{ StatusCode int }
		if err != nil || json.Unmarshal(raw, &e) != nil || json.Unmarshal(e.Result, &result) != nil {
			t.Fatalf("%s: %s %v", target, raw, err)
		}
		return result.StatusCode
	}
	// Persona ids from the production bundle, sent the way its UI does: encodeURIComponent(id).
	persona := "agent:main:main|sub:3f9a0c1d2e4b5a6f:t:0123456789ab"
	jsEncoded := "agent%3Amain%3Amain%7Csub%3A3f9a0c1d2e4b5a6f%3At%3A0123456789ab"
	for _, tc := range []struct{ target, sent string }{
		{"/__bili/sessions/" + jsEncoded + "/detail", "/__bili/sessions/" + url.PathEscape(persona) + "/detail"},
		{"/__bili/sessions/" + jsEncoded + "/tree", "/__bili/sessions/" + url.PathEscape(persona) + "/tree"},
		{"/__bili/sessions/" + jsEncoded + "/block-content?ref=b2", "/__bili/sessions/" + url.PathEscape(persona) + "/block-content?ref=b2"},
		{"/__bili/sessions/" + url.PathEscape("9b2e6f0a-1c3d|sub:task:a1b2c3d4") + "/message?ref=m00001", "/__bili/sessions/" + url.PathEscape("9b2e6f0a-1c3d|sub:task:a1b2c3d4") + "/message?ref=m00001"},
		{"/__bili/sessions/ses_01/detail", "/__bili/sessions/ses_01/detail"},
	} {
		seen = nil
		if status := read(tc.target); status != 200 || len(seen) != 1 || seen[0] != tc.sent {
			t.Fatalf("%s: %d, Bili saw %v", tc.target, status, seen)
		}
	}
	for _, target := range []string{
		"/__bili/sessions/a%2Fb/detail",           // encoded slash
		"/__bili/sessions/a%2F..%2Fconfig/detail", // traversal through an encoded slash
		"/__bili/sessions/%2E%2E/detail",          // encoded dot segment
		"/__bili/sessions/../config/detail",
		"/__bili/sessions/./detail",
		"/__bili/sessions/a%5Cb/detail",  // backslash
		"/__bili/sessions/a%252F/detail", // double encoding
		"/__bili/sessions/a%0Ab/detail",  // control character
		"/__bili/sessions/a%20b/detail",
		"/__bili/sessions/a%ZZ/detail",
		"/__bili/sessions/" + jsEncoded + "/delete",
		"/__bili/sessions/" + jsEncoded + "/detail/extra",
		"/__bili/sessions//detail",
		"/__bili/sessions/" + strings.Repeat("a", 513) + "/detail",
		"/__bili/config%7Cx", // other reads stay on the strict allowlist
		"/__bili/packs/user/a%3Ab",
	} {
		seen = nil
		if status := read(target); status != 400 || len(seen) != 0 {
			t.Fatalf("%s: %d, Bili saw %v", target, status, seen)
		}
	}
}
