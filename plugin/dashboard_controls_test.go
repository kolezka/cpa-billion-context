package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// The raw editor and Quick panel send JSONC; Bili's own parser is the authority, so the
// plugin only checks shape and forwards the exact text.
func TestPanelConfigFileForwardsJSONCBytes(t *testing.T) {
	f := newMTLSFixture(t, nil, []net.IP{net.ParseIP("127.0.0.1")}, tls.VersionTLS13)
	for _, text := range []string{
		"// raw editor\n{\n  \"debug\": true, /* quick */\n  \"models\": {\"m\": {\"context\": 1,},},\n}\n",
		"{\"note\": \"// not a comment, /* nor this */\", \"a\": [1, 2,],}",
		"{\"url\": \"http://x/*y*/\"}",
	} {
		f.hits = nil
		status, got := f.act(t, "PUT", "/__bili/config", `{"file":`+jsonString(t, text)+`}`)
		if status != 200 || len(f.hits) != 1 {
			t.Fatalf("%q: %d %s hits=%d", text, status, got, len(f.hits))
		}
		want := `{"file":` + jsonString(t, text) + `}`
		if f.hits[0].body != want {
			t.Fatalf("forwarded body changed:\n got %s\nwant %s", f.hits[0].body, want)
		}
	}
}

func TestPanelConfigFileRefusesMalformedJSONC(t *testing.T) {
	f := newMTLSFixture(t, nil, []net.IP{net.ParseIP("127.0.0.1")}, tls.VersionTLS13)
	for _, text := range []string{
		"{\"security\": {\"adminRelay\": true}, /* c */ \"security\": {}}",
		"{\"a\": 1, // dup\n \"a\": 2,}",
		"{\"a\": 1 /* open",
		"{\"a\": \"open",
		"[1, 2,]",
		"{\"a\": 1,,}",
		"{,}",
		"// only a comment",
		"{\"a\": 1} trailing",
	} {
		f.hits = nil
		status, got := f.act(t, "PUT", "/__bili/config", `{"file":`+jsonString(t, text)+`}`)
		if status != 400 || !strings.Contains(got, "file must be the config") || len(f.hits) != 0 {
			t.Errorf("%q: %d %s hits=%d", text, status, got, len(f.hits))
		}
	}
}

// Bili's upstream test waits up to 15 s and its management listener cuts requests at 30 s,
// so the plugin client must outwait the first and stay under the second.
func TestManagementClientOutwaitsBiliUpstreamTest(t *testing.T) {
	f := newMTLSFixture(t, nil, []net.IP{net.ParseIP("127.0.0.1")}, tls.VersionTLS13)
	link, err := loadManagementLink(f.sidecar.URL)
	if err != nil || link == nil {
		t.Fatal(err)
	}
	if link.client.Timeout <= 15*time.Second || link.client.Timeout >= 30*time.Second {
		t.Fatalf("management client timeout %s, want between 15s and 30s", link.client.Timeout)
	}
}

func TestManagementSlowUpstreamTestResultReachesPanel(t *testing.T) {
	if testing.Short() {
		t.Skip("waits 13 s")
	}
	f := newMTLSFixture(t, nil, []net.IP{net.ParseIP("127.0.0.1")}, tls.VersionTLS13)
	ca := f.ca
	scert, skey := ca.issue(t, "slow-server", x509.ExtKeyUsageServerAuth, []net.IP{net.ParseIP("127.0.0.1")}, nil)
	pair, err := tls.X509KeyPair(scert, skey)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(ca.cert)
	slow := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(13 * time.Second)
		w.WriteHeader(502)
		_, _ = w.Write([]byte(`{"error":"upstream unreachable: synthetic timeout"}`))
	}))
	slow.TLS = &tls.Config{Certificates: []tls.Certificate{pair}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: pool, MinVersion: tls.VersionTLS13}
	slow.StartTLS()
	t.Cleanup(slow.Close)
	_, port, _ := net.SplitHostPort(slow.Listener.Addr().String())
	t.Setenv("BILI_MC_PORT", port)
	status, got := f.act(t, "POST", "/__bili/upstream/test", nil)
	if status != 502 || !strings.Contains(got, "synthetic timeout") {
		t.Fatalf("%d %s", status, got)
	}
}

func jsonString(t *testing.T, s string) string {
	t.Helper()
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
