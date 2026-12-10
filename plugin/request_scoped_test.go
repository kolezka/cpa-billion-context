package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

// Local listener and sidecar transport failures say nothing about the shared plugin credential.
// A plain error becomes plugin_error and the host cools the credential, blocking every bc/ turn.
func TestLocalTurnFailuresAreRequestScoped(t *testing.T) {
	req := execRequest{Model: "bc/claude-opus-5-5", SourceFormat: "openai", CallbackID: "fixture", OriginalRequest: []byte(`{"model":"bc/claude-opus-5-5","messages":[],"stream":false}`)}
	drain := func(r *http.Response) error { _, err := io.Copy(io.Discard, r.Body); return err }
	assertScoped := func(t *testing.T, err error) {
		t.Helper()
		var detail *envelopeError
		if !errors.As(err, &detail) || detail.Code != "request_scoped" {
			t.Fatalf("err = %#v, want request_scoped", err)
		}
	}

	t.Run("callback port busy", func(t *testing.T) {
		busy, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer busy.Close()
		t.Setenv("BILI_CALLBACK_ADDR", busy.Addr().String())
		hub.shutdown()
		t.Cleanup(hub.shutdown)
		assertScoped(t, runTurn(context.Background(), config{Sidecar: "http://127.0.0.1:9"}, req, nil, drain))
	})

	t.Run("sidecar drops the connection", func(t *testing.T) {
		t.Setenv("BILI_CALLBACK_ADDR", "")
		hub.shutdown()
		t.Cleanup(hub.shutdown)
		sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, _, _ := w.(http.Hijacker).Hijack()
			conn.Close()
		}))
		defer sidecar.Close()
		assertScoped(t, runTurn(context.Background(), config{Sidecar: sidecar.URL}, req, nil, drain))
	})

	t.Run("client gone", func(t *testing.T) {
		t.Setenv("BILI_CALLBACK_ADDR", "")
		hub.shutdown()
		t.Cleanup(hub.shutdown)
		ctx, cancel := context.WithCancel(context.Background())
		release := make(chan struct{})
		sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			cancel()
			<-release
		}))
		defer sidecar.Close()
		defer close(release)
		assertScoped(t, runTurn(ctx, config{Sidecar: sidecar.URL}, req, nil, drain))
	})
}
