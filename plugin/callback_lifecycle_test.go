package main

import (
	"net"
	"testing"
)

func freeLoopbackAddr(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()
	return addr
}

// A busy pinned port must not poison every later turn: once it frees up, the hub starts.
func TestCallbackHubRetriesAfterFailedStart(t *testing.T) {
	var h callbackHub
	addr := freeLoopbackAddr(t)
	t.Setenv("BILI_CALLBACK_ADDR", addr)
	blocker, err := net.Listen("tcp4", addr)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.start(); err == nil {
		t.Fatal("start succeeded on a busy port")
	}
	blocker.Close()
	origin, err := h.start()
	if err != nil {
		t.Fatalf("start stayed failed after the port was freed: %v", err)
	}
	if origin != "http://"+addr {
		t.Fatalf("origin %q, want http://%s", origin, addr)
	}
	h.shutdown()
}

// The host keeps the image mapped across reloads, so shutdown must free the pinned port for the next image.
func TestCallbackHubShutdownReleasesPort(t *testing.T) {
	var h callbackHub
	addr := freeLoopbackAddr(t)
	t.Setenv("BILI_CALLBACK_ADDR", addr)
	if _, err := h.start(); err != nil {
		t.Fatal(err)
	}
	h.shutdown()
	l, err := net.Listen("tcp4", addr)
	if err != nil {
		t.Fatalf("port still bound after shutdown: %v", err)
	}
	l.Close()
}

func TestRegisterFailsWithoutStartedHub(t *testing.T) {
	var h callbackHub
	defer func() {
		if recover() != nil {
			t.Fatal("register panicked on a hub that never started")
		}
	}()
	if _, _, err := h.register(t.Context(), nil); err == nil {
		t.Fatal("register succeeded without a started hub")
	}
}
