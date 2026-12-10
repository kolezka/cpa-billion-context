package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCancelTurnContextBeforeSidecarHeaders(t *testing.T) {
	accepted, disconnected, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			t.Error(err)
			return
		}
		close(accepted)
		select {
		case <-r.Context().Done():
			close(disconnected)
		case <-release:
		}
	}))
	defer server.Close()
	defer close(release)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	req := execRequest{Stream: true, Model: "bc/fixture", SourceFormat: "openai", CallbackID: "scope", OriginalRequest: []byte(`{"model":"bc/fixture","stream":true,"messages":[]}`)}
	go func() {
		done <- runTurn(ctx, config{server.URL, "fixture"}, req, nil, func(*http.Response) error { t.Error("received unexpected headers"); return nil })
	}()
	select {
	case <-accepted:
	case err := <-done:
		t.Fatalf("turn ended before acceptance: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("sidecar did not receive turn")
	}
	cancel()
	select {
	case <-disconnected:
	case <-time.After(2 * time.Second):
		t.Fatal("turn cancellation did not close sidecar connection")
	}
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("canceled turn returned success")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("canceled turn did not return")
	}
}
