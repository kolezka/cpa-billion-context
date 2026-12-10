package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// mtlsCA is a throwaway test authority. Nothing here is reused outside tests.
type mtlsCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
	pem  []byte
}

var mtlsSerial int64 = 10

func newMTLSCA(t *testing.T, name string) *mtlsCA {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	mtlsSerial++
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(mtlsSerial), Subject: pkix.Name{CommonName: name}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	return &mtlsCA{cert, key, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})}
}

// issue returns PEM cert and key for a leaf; ips become IP SANs.
func (ca *mtlsCA) issue(t *testing.T, cn string, usage x509.ExtKeyUsage, ips []net.IP, dns []string) ([]byte, []byte) {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	mtlsSerial++
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(mtlsSerial), Subject: pkix.Name{CommonName: cn}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{usage}, IPAddresses: ips, DNSNames: dns}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	kb, _ := x509.MarshalECPrivateKey(key)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kb})
}

func writeTemp(t *testing.T, dir, name string, b []byte) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, b, 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

type mtlsHit struct {
	method, uri, body, peer, contentType string
	headers                              http.Header
}

type mtlsFixture struct {
	sidecar     *httptest.Server // legacy plain HTTP Bili origin
	legacyHits  *[]panelHit
	server      *httptest.Server // mutual TLS management listener
	hits        []mtlsHit
	ca, rogueCA *mtlsCA
	dir         string
	env         map[string]string
}

// newMTLSFixture starts a TLS 1.3 listener that requires a client certificate from ca.
// serverCA signs its certificate; serverIPs are its IP SANs.
func newMTLSFixture(t *testing.T, serverCA func(f *mtlsFixture) *mtlsCA, serverIPs []net.IP, maxVersion uint16) *mtlsFixture {
	t.Helper()
	f := &mtlsFixture{ca: newMTLSCA(t, "test-ca"), rogueCA: newMTLSCA(t, "rogue-ca"), dir: t.TempDir()}
	f.sidecar, f.legacyHits = panelUpstream(t)
	signer := f.ca
	if serverCA != nil {
		signer = serverCA(f)
	}
	scert, skey := signer.issue(t, "test-server", x509.ExtKeyUsageServerAuth, serverIPs, []string{"localhost"})
	pair, err := tls.X509KeyPair(scert, skey)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(f.ca.cert)
	f.server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		peer := ""
		if r.TLS != nil && len(r.TLS.PeerCertificates) > 0 {
			peer = r.TLS.PeerCertificates[0].Subject.CommonName
		}
		f.hits = append(f.hits, mtlsHit{r.Method, r.URL.RequestURI(), string(b), peer, r.Header.Get("Content-Type"), r.Header.Clone()})
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	f.server.TLS = &tls.Config{Certificates: []tls.Certificate{pair}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: pool, MinVersion: tls.VersionTLS12, MaxVersion: maxVersion}
	f.server.StartTLS()
	t.Cleanup(f.server.Close)
	ccert, ckey := f.ca.issue(t, "test-client", x509.ExtKeyUsageClientAuth, nil, nil)
	_, port, _ := net.SplitHostPort(f.server.Listener.Addr().String())
	f.env = map[string]string{
		"BILI_MC_PORT":             port,
		"BILI_MC_CLIENT_CERT_FILE": writeTemp(t, f.dir, "client.crt", ccert),
		"BILI_MC_CLIENT_KEY_FILE":  writeTemp(t, f.dir, "client.key", ckey),
		"BILI_MC_CA_FILE":          writeTemp(t, f.dir, "ca.crt", f.ca.pem),
	}
	f.apply(t)
	return f
}

func (f *mtlsFixture) apply(t *testing.T) {
	for _, k := range []string{"BILI_MC_PORT", "BILI_MC_CLIENT_CERT_FILE", "BILI_MC_CLIENT_KEY_FILE", "BILI_MC_CA_FILE"} {
		t.Setenv(k, f.env[k])
	}
}

func (f *mtlsFixture) act(t *testing.T, method, target string, body any) (int, string) {
	t.Helper()
	return panelCall(t, f.sidecar.URL, "POST", panelPath, panelAction(method, target, body))
}

func clearMTLSEnv(t *testing.T) {
	for _, k := range []string{"BILI_MC_PORT", "BILI_MC_CLIENT_CERT_FILE", "BILI_MC_CLIENT_KEY_FILE", "BILI_MC_CA_FILE"} {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
}

var loopbackIP = []net.IP{net.ParseIP("127.0.0.1")}

func TestPanelMTLSForwardsSupportedActions(t *testing.T) {
	f := newMTLSFixture(t, nil, loopbackIP, tls.VersionTLS13)
	fileText := "{\n  \"billing\": {\"prices\": {\"m\": {\"input\": 1.50, \"output\": 1e2}}},\n  \"passthrough\": false\n}"
	fileBody, _ := json.Marshal(map[string]string{"file": fileText})
	packText := "{\n  \"name\": \"my.pack\",\n  \"rules\": []\n}"
	packBody, _ := json.Marshal(map[string]string{"json": packText})
	for _, tc := range []struct{ method, target, body, sentURI, sent string }{
		{"POST", "/__bili/update/check", `{}`, "/__bili/update/check", `{}`},
		{"POST", "/__bili/update/install", `{"version":"0.1.217"}`, "/__bili/update/install", `{"version":"0.1.217"}`},
		{"POST", "/__bili/update/install", `{"version":"0.1.216-ref-floor.3"}`, "/__bili/update/install", `{"version":"0.1.216-ref-floor.3"}`},
		{"POST", "/__bili/update/install", `{"version":"10.0.0-rc.1"}`, "/__bili/update/install", `{"version":"10.0.0-rc.1"}`},
		{"POST", "/__bili/upstream/test", "", "/__bili/upstream/test", ""},
		{"POST", "/__bili/notices/dismiss", `{"id":"code-trim"}`, "/__bili/notices/dismiss", `{"id":"code-trim"}`},
		{"POST", "/__bili/host-plugins/dismiss", `{"id":"json-fold"}`, "/__bili/host-plugins/dismiss", `{"id":"json-fold"}`},
		{"POST", "/__bili/storage/split-brain/ack", `{"sessionId":"agent:main:main|sub:x"}`, "/__bili/storage/split-brain/ack", `{"sessionId":"agent:main:main|sub:x"}`},
		{"POST", "/__bili/conflicts/clear", "", "/__bili/conflicts/clear", ""},
		{"POST", "/__bili/conflicts/clear?session=" + url.QueryEscape("agent:main:main|sub:x"), "", "/__bili/conflicts/clear?session=" + url.QueryEscape("agent:main:main|sub:x"), ""},
		{"PUT", "/__bili/config", `{"passthrough":true}`, "/__bili/config", `{"passthrough":true}`},
		{"PUT", "/__bili/config", `{"billing":{"prices":{"m":{"input":3}}}}`, "/__bili/config", `{"billing":{"prices":{"m":{"input":3}}}}`},
		// Raw config text is forwarded byte for byte so Bili parses its numbers.
		{"PUT", "/__bili/config", string(fileBody), "/__bili/config", string(fileBody)},
		{"PUT", "/__bili/config", `{"upstreamProxyMode":"manual","upstreamProxy":"http://127.0.0.1:3128"}`, "/__bili/config", `{"upstreamProxyMode":"manual","upstreamProxy":"http://127.0.0.1:3128"}`},
		{"PUT", "/__bili/config", `{"upstreamProxyMode":"auto","upstreamProxy":null}`, "/__bili/config", `{"upstreamProxyMode":"auto","upstreamProxy":null}`},
		{"PUT", "/__bili/external-summary/credential", `{"name":"OPENAI_API_KEY","key":"sk-test-value"}`, "/__bili/external-summary/credential", `{"name":"OPENAI_API_KEY","key":"sk-test-value"}`},
		{"PUT", "/__bili/external-summary/credential", `{"name":"OPENAI_API_KEY","key":null}`, "/__bili/external-summary/credential", `{"name":"OPENAI_API_KEY","key":null}`},
		{"PUT", "/__bili/packs/user/my.pack", string(packBody), "/__bili/packs/user/my.pack", string(packBody)},
		{"PUT", "/__bili/packs/user/team_v2-final", `{"json":"{}"}`, "/__bili/packs/user/team_v2-final", `{"json":"{}"}`},
		{"DELETE", "/__bili/packs/user/my.pack", "", "/__bili/packs/user/my.pack", ""},
	} {
		var body any
		if tc.body != "" {
			body = tc.body
		}
		f.hits = nil
		*f.legacyHits = nil
		status, got := f.act(t, tc.method, tc.target, body)
		if status != 200 || got != `{"ok":true}` {
			t.Errorf("%s %s: %d %s", tc.method, tc.target, status, got)
			continue
		}
		if len(*f.legacyHits) != 0 {
			t.Errorf("%s %s: write used plain HTTP %+v", tc.method, tc.target, *f.legacyHits)
		}
		if len(f.hits) != 1 {
			t.Errorf("%s %s: mTLS saw %d requests", tc.method, tc.target, len(f.hits))
			continue
		}
		h := f.hits[0]
		if h.method != tc.method || h.uri != tc.sentURI || h.body != tc.sent || h.peer != "test-client" {
			t.Errorf("%s %s: mTLS saw %+v", tc.method, tc.target, h)
		}
		if (tc.sent == "") != (h.contentType == "") {
			t.Errorf("%s %s: content type %q", tc.method, tc.target, h.contentType)
		}
		for _, k := range []string{"Authorization", "Cookie", "Origin", "X-Management-Key", "Proxy-Authorization"} {
			if h.headers.Get(k) != "" {
				t.Errorf("%s %s: forwarded %s", tc.method, tc.target, k)
			}
		}
	}
}

func TestPanelMTLSDeniesMalformedActions(t *testing.T) {
	f := newMTLSFixture(t, nil, loopbackIP, tls.VersionTLS13)
	secret := rand.Text()
	for _, tc := range []struct {
		name, method, target string
		body                 any
		want                 int
	}{
		{"install no body", "POST", "/__bili/update/install", nil, 400},
		{"install empty", "POST", "/__bili/update/install", `{"version":""}`, 400},
		{"install two part", "POST", "/__bili/update/install", `{"version":"1.2"}`, 400},
		{"install v prefix", "POST", "/__bili/update/install", `{"version":"v1.2.3"}`, 400},
		{"install leading zero", "POST", "/__bili/update/install", `{"version":"01.2.3"}`, 400},
		{"install numeric prerelease leading zero", "POST", "/__bili/update/install", `{"version":"1.2.3-01"}`, 400},
		{"install empty prerelease", "POST", "/__bili/update/install", `{"version":"1.2.3-"}`, 400},
		{"install empty prerelease part", "POST", "/__bili/update/install", `{"version":"1.2.3-a..b"}`, 400},
		{"install build metadata", "POST", "/__bili/update/install", `{"version":"1.2.3+build"}`, 400},
		{"install whitespace", "POST", "/__bili/update/install", `{"version":" 1.2.3"}`, 400},
		{"install url", "POST", "/__bili/update/install", `{"version":"https://evil.invalid/x.tgz"}`, 400},
		{"install path", "POST", "/__bili/update/install", `{"version":"../../x"}`, 400},
		{"install tag", "POST", "/__bili/update/install", `{"version":"latest"}`, 400},
		{"install number", "POST", "/__bili/update/install", `{"version":1}`, 400},
		{"install extra key", "POST", "/__bili/update/install", `{"version":"1.2.3","registry":"x"}`, 400},
		{"install huge", "POST", "/__bili/update/install", `{"version":"1.2.3-` + strings.Repeat("a", 200) + `"}`, 400},
		{"install query", "POST", "/__bili/update/install?x=1", `{"version":"1.2.3"}`, 400},
		{"check body", "POST", "/__bili/update/check", `{"channel":"x"}`, 400},
		{"check array", "POST", "/__bili/update/check", `[]`, 400},
		{"upstream test body", "POST", "/__bili/upstream/test", `{}`, 400},
		{"upstream test query", "POST", "/__bili/upstream/test?url=http://x", nil, 400},
		{"global clear body", "POST", "/__bili/conflicts/clear", `{}`, 400},
		{"config file not string", "PUT", "/__bili/config", `{"file":{}}`, 400},
		{"config file not json", "PUT", "/__bili/config", `{"file":"not json"}`, 400},
		{"config file not object", "PUT", "/__bili/config", `{"file":"[]"}`, 400},
		{"config file duplicate keys", "PUT", "/__bili/config", `{"file":"{\"passthrough\":true,\"passthrough\":false}"}`, 400},
		{"config file plus key", "PUT", "/__bili/config", `{"file":"{}","passthrough":true}`, 403},
		{"proxy mode invalid", "PUT", "/__bili/config", `{"upstreamProxyMode":"always","upstreamProxy":null}`, 400},
		{"proxy number", "PUT", "/__bili/config", `{"upstreamProxyMode":"manual","upstreamProxy":1}`, 400},
		{"proxy without mode", "PUT", "/__bili/config", `{"upstreamProxy":"http://x"}`, 403},
		{"mode without proxy", "PUT", "/__bili/config", `{"upstreamProxyMode":"direct"}`, 403},
		{"providers", "PUT", "/__bili/config", `{"providers":{}}`, 403},
		{"compress", "PUT", "/__bili/config", `{"compress":{}}`, 403},
		{"dsh", "PUT", "/__bili/config", `{"dsh":{}}`, 403},
		{"credential extra key", "PUT", "/__bili/external-summary/credential", `{"name":"K","key":"` + secret + `","url":"x"}`, 400},
		{"credential number key", "PUT", "/__bili/external-summary/credential", `{"name":"K","key":7}`, 400},
		{"credential missing key", "PUT", "/__bili/external-summary/credential", `{"name":"K"}`, 400},
		{"credential bad name", "PUT", "/__bili/external-summary/credential", `{"name":"../K","key":"` + secret + `"}`, 400},
		{"credential duplicate key", "PUT", "/__bili/external-summary/credential", `{"name":"K","key":"a","key":"` + secret + `"}`, 400},
		{"credential case folded", "PUT", "/__bili/external-summary/credential", `{"name":"K","Key":"` + secret + `"}`, 400},
		{"credential trailing", "PUT", "/__bili/external-summary/credential", `{"name":"K","key":"` + secret + `"} x`, 400},
		{"credential control char", "PUT", "/__bili/external-summary/credential", `{"name":"K","key":"a\n` + secret + `"}`, 400},
		{"credential query", "PUT", "/__bili/external-summary/credential?k=" + secret, `{"name":"K","key":null}`, 400},
		{"credential wrong method", "POST", "/__bili/external-summary/credential", `{"name":"K","key":null}`, 403},
		{"pack dot dot", "PUT", "/__bili/packs/user/..", `{"json":"{}"}`, 400},
		{"pack embedded dot dot", "PUT", "/__bili/packs/user/a..b", `{"json":"{}"}`, 400},
		{"pack leading dot", "PUT", "/__bili/packs/user/.hidden", `{"json":"{}"}`, 400},
		{"pack leading dash", "DELETE", "/__bili/packs/user/-x", nil, 400},
		{"pack encoded slash", "PUT", "/__bili/packs/user/a%2Fb", `{"json":"{}"}`, 400},
		{"pack encoded dot", "DELETE", "/__bili/packs/user/a%2Eb", nil, 400},
		{"pack encoded letter", "DELETE", "/__bili/packs/user/%61", nil, 400},
		{"pack nested", "DELETE", "/__bili/packs/user/a/b", nil, 403},
		{"pack colon", "DELETE", "/__bili/packs/user/a:b", nil, 400},
		{"pack long", "DELETE", "/__bili/packs/user/" + strings.Repeat("a", 129), nil, 400},
		{"pack empty", "DELETE", "/__bili/packs/user/", nil, 400},
		{"pack query", "DELETE", "/__bili/packs/user/a?x=1", nil, 400},
		{"pack delete body", "DELETE", "/__bili/packs/user/a", `{}`, 400},
		{"pack body not string", "PUT", "/__bili/packs/user/a", `{"json":{}}`, 400},
		{"pack body invalid json", "PUT", "/__bili/packs/user/a", `{"json":"{"}`, 400},
		{"pack body extra key", "PUT", "/__bili/packs/user/a", `{"json":"{}","path":"x"}`, 400},
		{"pack templates write", "PUT", "/__bili/packs/templates", `{"json":"{}"}`, 403},
		{"pack builtin", "PUT", "/__bili/packs/a", `{"json":"{}"}`, 403},
		{"pack patch", "PATCH", "/__bili/packs/user/a", `{"json":"{}"}`, 403},
		{"shutdown", "POST", "/__bili/shutdown", nil, 403},
		{"restart", "POST", "/__bili/restart", nil, 403},
		{"arbitrary", "POST", "/__bili/anything", `{}`, 403},
		{"absolute", "POST", "https://127.0.0.1:1/__bili/update/check", `{}`, 400},
		{"encoded route", "POST", "/__bili/update%2Fcheck", `{}`, 400},
		{"dot segment", "POST", "/__bili/x/../update/check", `{}`, 400},
	} {
		f.hits = nil
		*f.legacyHits = nil
		status, got := f.act(t, tc.method, tc.target, tc.body)
		var msg struct{ Error string }
		if status != tc.want || json.Unmarshal([]byte(got), &msg) != nil || msg.Error == "" {
			t.Errorf("%s: %d %s", tc.name, status, got)
		}
		if strings.Contains(got, secret) || strings.Contains(got, "sk-") {
			t.Errorf("%s: reply echoed a credential: %s", tc.name, got)
		}
		if len(f.hits) != 0 || len(*f.legacyHits) != 0 {
			t.Errorf("%s: reached Bili %+v %+v", tc.name, f.hits, *f.legacyHits)
		}
	}
}

// The listener requires a client certificate from the test CA, so a wrong or
// missing identity never reaches a handler.
func TestPanelMTLSRequiresClientIdentity(t *testing.T) {
	f := newMTLSFixture(t, nil, loopbackIP, tls.VersionTLS13)
	rogueCert, rogueKey := f.rogueCA.issue(t, "rogue-client", x509.ExtKeyUsageClientAuth, nil, nil)
	serverUsage, serverUsageKey := f.ca.issue(t, "server-only", x509.ExtKeyUsageServerAuth, nil, nil)
	for _, tc := range []struct {
		name       string
		cert, key  []byte
		wantStatus int
	}{
		{"client cert from another CA", rogueCert, rogueKey, 502},
		{"server-auth certificate as client", serverUsage, serverUsageKey, 502},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.env["BILI_MC_CLIENT_CERT_FILE"] = writeTemp(t, f.dir, "c-"+strconv.Itoa(int(mtlsSerial))+".crt", tc.cert)
			f.env["BILI_MC_CLIENT_KEY_FILE"] = writeTemp(t, f.dir, "c-"+strconv.Itoa(int(mtlsSerial))+".key", tc.key)
			f.apply(t)
			f.hits = nil
			*f.legacyHits = nil
			status, got := f.act(t, "POST", "/__bili/notices/dismiss", `{"id":"a"}`)
			if status != tc.wantStatus || !strings.Contains(got, `"error"`) || len(f.hits) != 0 || len(*f.legacyHits) != 0 {
				t.Fatalf("%d %s mtls=%+v http=%+v", status, got, f.hits, *f.legacyHits)
			}
		})
	}
	// A direct client without any certificate is refused by the listener itself.
	pool := x509.NewCertPool()
	pool.AddCert(f.ca.cert)
	anon := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS13}}}
	f.hits = nil
	if res, err := anon.Post(f.server.URL+"/__bili/notices/dismiss", "application/json", strings.NewReader(`{"id":"a"}`)); err == nil {
		res.Body.Close()
		t.Fatalf("anonymous client got %d", res.StatusCode)
	}
	if len(f.hits) != 0 {
		t.Fatalf("anonymous client reached the handler")
	}
}

func TestPanelMTLSVerifiesServer(t *testing.T) {
	for _, tc := range []struct {
		name string
		ca   func(*mtlsFixture) *mtlsCA
		ips  []net.IP
		max  uint16
	}{
		{"server cert from another CA", func(f *mtlsFixture) *mtlsCA { return f.rogueCA }, loopbackIP, tls.VersionTLS13},
		{"server cert without 127.0.0.1 SAN", nil, []net.IP{net.ParseIP("127.0.0.2")}, tls.VersionTLS13},
		{"server cert with only a DNS name", nil, nil, tls.VersionTLS13},
		{"server limited to TLS 1.2", nil, loopbackIP, tls.VersionTLS12},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newMTLSFixture(t, tc.ca, tc.ips, tc.max)
			status, got := f.act(t, "POST", "/__bili/notices/dismiss", `{"id":"a"}`)
			if status != 502 || !strings.Contains(got, `"error"`) || len(f.hits) != 0 || len(*f.legacyHits) != 0 {
				t.Fatalf("%d %s mtls=%+v http=%+v", status, got, f.hits, *f.legacyHits)
			}
		})
	}
}

// Any partial or malformed setup fails closed for every write, including the
// legacy allowlist, and never falls back to plain HTTP.
func TestPanelMTLSMisconfiguredFailsClosed(t *testing.T) {
	f := newMTLSFixture(t, nil, loopbackIP, tls.VersionTLS13)
	good := map[string]string{}
	for k, v := range f.env {
		good[k] = v
	}
	sidecarPort := f.sidecar.Listener.Addr().(*net.TCPAddr).Port
	keyOnly := writeTemp(t, f.dir, "garbage.pem", []byte("not a pem"))
	for _, tc := range []struct {
		name string
		set  map[string]string
	}{
		{"port only", map[string]string{"BILI_MC_CLIENT_CERT_FILE": "", "BILI_MC_CLIENT_KEY_FILE": "", "BILI_MC_CA_FILE": ""}},
		{"missing CA", map[string]string{"BILI_MC_CA_FILE": ""}},
		{"missing key", map[string]string{"BILI_MC_CLIENT_KEY_FILE": ""}},
		{"missing cert", map[string]string{"BILI_MC_CLIENT_CERT_FILE": ""}},
		{"missing port", map[string]string{"BILI_MC_PORT": ""}},
		{"port zero", map[string]string{"BILI_MC_PORT": "0"}},
		{"port too large", map[string]string{"BILI_MC_PORT": "65536"}},
		{"port leading zero", map[string]string{"BILI_MC_PORT": "0" + good["BILI_MC_PORT"]}},
		{"port signed", map[string]string{"BILI_MC_PORT": "+" + good["BILI_MC_PORT"]}},
		{"port with host", map[string]string{"BILI_MC_PORT": "127.0.0.1:" + good["BILI_MC_PORT"]}},
		{"port same as Bili HTTP", map[string]string{"BILI_MC_PORT": strconv.Itoa(sidecarPort)}},
		{"unreadable CA", map[string]string{"BILI_MC_CA_FILE": filepath.Join(f.dir, "absent.crt")}},
		{"CA without certificates", map[string]string{"BILI_MC_CA_FILE": keyOnly}},
		{"CA file holds the key", map[string]string{"BILI_MC_CA_FILE": good["BILI_MC_CLIENT_KEY_FILE"]}},
		{"mismatched key pair", map[string]string{"BILI_MC_CLIENT_KEY_FILE": writeTemp(t, f.dir, "other.key", func() []byte { _, k := f.ca.issue(t, "x", x509.ExtKeyUsageClientAuth, nil, nil); return k }())}},
		{"relative cert path", map[string]string{"BILI_MC_CLIENT_CERT_FILE": "client.crt"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for k, v := range good {
				f.env[k] = v
			}
			for k, v := range tc.set {
				f.env[k] = v
			}
			f.apply(t)
			for _, a := range []struct{ method, target, body string }{
				{"POST", "/__bili/notices/dismiss", `{"id":"a"}`},
				{"PUT", "/__bili/config", `{"passthrough":true}`},
				{"POST", "/__bili/update/check", `{}`},
			} {
				f.hits = nil
				*f.legacyHits = nil
				status, got := f.act(t, a.method, a.target, a.body)
				if status != 503 || !strings.Contains(got, "BILI_MC_") || len(f.hits) != 0 || len(*f.legacyHits) != 0 {
					t.Fatalf("%s %s: %d %s mtls=%+v http=%+v", a.method, a.target, status, got, f.hits, *f.legacyHits)
				}
			}
		})
	}
}

// Without any BILI_MC_* setting the reduced legacy allowlist keeps working over
// the existing origin and newly supported actions explain the missing setup.
func TestPanelLegacyNeedsMTLSForNewActions(t *testing.T) {
	clearMTLSEnv(t)
	server, hits := panelUpstream(t)
	for _, tc := range []struct{ method, target, body string }{
		{"POST", "/__bili/update/check", `{}`},
		{"POST", "/__bili/update/install", `{"version":"1.2.3"}`},
		{"POST", "/__bili/upstream/test", ""},
		{"POST", "/__bili/conflicts/clear", ""},
		{"PUT", "/__bili/config", `{"file":"{}"}`},
		{"PUT", "/__bili/config", `{"upstreamProxyMode":"direct","upstreamProxy":null}`},
		{"PUT", "/__bili/external-summary/credential", `{"name":"K","key":"sk-legacy-secret"}`},
		{"PUT", "/__bili/packs/user/my.pack", `{"json":"{}"}`},
		{"DELETE", "/__bili/packs/user/my.pack", ""},
	} {
		var body any
		if tc.body != "" {
			body = tc.body
		}
		*hits = nil
		status, got := panelCall(t, server.URL, "POST", panelPath, panelAction(tc.method, tc.target, body))
		if status != 403 || !strings.Contains(got, "BILI_MC_") || strings.Contains(got, "sk-legacy-secret") || len(*hits) != 0 {
			t.Errorf("%s %s: %d %s %+v", tc.method, tc.target, status, got, *hits)
		}
	}
	*hits = nil
	if status, got := panelCall(t, server.URL, "POST", panelPath, panelAction("POST", "/__bili/notices/dismiss", `{"id":"a"}`)); status != 200 || got != `{"ok":true}` || len(*hits) != 1 {
		t.Fatalf("legacy dismiss: %d %s %+v", status, got, *hits)
	}
}

func TestPanelDottedPackReads(t *testing.T) {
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
	for _, target := range []string{"/__bili/packs/user/my.pack", "/__bili/packs/user/a.b.c", "/__bili/packs/user/mine"} {
		seen = nil
		if status := read(target); status != 200 || len(seen) != 1 || seen[0] != target {
			t.Fatalf("%s: %d %v", target, status, seen)
		}
	}
	for _, target := range []string{"/__bili/packs/user/..", "/__bili/packs/user/a..b", "/__bili/packs/user/.a", "/__bili/packs/user/a%2Eb", "/__bili/packs/user/a%2Fb", "/__bili/packs/user/" + strings.Repeat("a", 129)} {
		seen = nil
		if status := read(target); status != 400 || len(seen) != 0 {
			t.Fatalf("%s: %d %v", target, status, seen)
		}
	}
}
