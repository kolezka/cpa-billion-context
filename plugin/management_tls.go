package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"time"
)

const managementSetup = "Set BILI_MC_PORT, BILI_MC_CLIENT_CERT_FILE, BILI_MC_CLIENT_KEY_FILE and BILI_MC_CA_FILE"

var managementVars = []string{"BILI_MC_PORT", "BILI_MC_CLIENT_CERT_FILE", "BILI_MC_CLIENT_KEY_FILE", "BILI_MC_CA_FILE"}
var managementPort = regexp.MustCompile(`^[1-9][0-9]{0,4}$`)

// managementLink is the mutual TLS client for Bili's management listener on
// https://127.0.0.1:<BILI_MC_PORT>. Every panel write uses it once configured.
type managementLink struct {
	origin string
	client *http.Client
}

// loadManagementLink returns nil and no error only when no BILI_MC_* variable
// is set. Any partial or unusable setup is an error, so callers fail closed.
// Errors name variables, never file contents.
func loadManagementLink(sidecarOrigin string) (*managementLink, error) {
	set := 0
	for _, k := range managementVars {
		if os.Getenv(k) != "" {
			set++
		}
	}
	if set == 0 {
		return nil, nil
	}
	if set != len(managementVars) {
		return nil, errors.New("Bili Management Center mTLS is partly configured. " + managementSetup + " together.")
	}
	port := os.Getenv("BILI_MC_PORT")
	if n, err := strconv.Atoi(port); err != nil || !managementPort.MatchString(port) || n > 65535 {
		return nil, errors.New("BILI_MC_PORT must be a TCP port number from 1 to 65535")
	}
	if u, err := url.Parse(sidecarOrigin); err != nil || u.Port() == port {
		return nil, errors.New("BILI_MC_PORT must differ from the BILI_SIDECAR_URL port")
	}
	read := func(name string) ([]byte, bool) {
		p := os.Getenv(name)
		if !filepath.IsAbs(p) {
			return nil, false
		}
		b, err := os.ReadFile(p)
		return b, err == nil
	}
	certPEM, okCert := read("BILI_MC_CLIENT_CERT_FILE")
	keyPEM, okKey := read("BILI_MC_CLIENT_KEY_FILE")
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if !okCert || !okKey || err != nil {
		return nil, errors.New("BILI_MC_CLIENT_CERT_FILE and BILI_MC_CLIENT_KEY_FILE must be absolute paths to a readable PEM client certificate and its matching key")
	}
	caPEM, okCA := read("BILI_MC_CA_FILE")
	pool := x509.NewCertPool()
	if !okCA || !pool.AppendCertsFromPEM(caPEM) {
		return nil, errors.New("BILI_MC_CA_FILE must be an absolute path to a readable PEM CA certificate")
	}
	addr := net.JoinHostPort("127.0.0.1", port)
	// ServerName is an IP literal, so Go verifies the certificate's IP SAN.
	conf := &tls.Config{MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13, RootCAs: pool, ServerName: "127.0.0.1", Certificates: []tls.Certificate{pair}}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{
		Proxy:               nil,
		TLSClientConfig:     conf,
		TLSHandshakeTimeout: 5 * time.Second,
		DisableKeepAlives:   true,
		// The destination is fixed whatever URL a request carries.
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return dialer.DialContext(ctx, "tcp", addr) },
	}
	// Bili gives its fixed upstream test 15s and closes requests after 30s, so wait between the two.
	client := &http.Client{Transport: transport, Timeout: 25 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &managementLink{origin: "https://" + addr, client: client}, nil
}
