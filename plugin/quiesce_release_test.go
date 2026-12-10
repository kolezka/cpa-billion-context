package main

import (
	"net"
	"testing"
)

// On hot reload the host quiesces the old image and never shuts it down, so a successful
// quiesce must free the pinned callback port for the replacement image.
func TestQuiesceReleasesPinnedCallbackPort(t *testing.T) {
	addr := freeLoopbackAddr(t)
	t.Setenv("BILI_CALLBACK_ADDR", addr)
	hub.shutdown()
	t.Cleanup(func() { hub.shutdown(); admission.resume() })
	if _, err := hub.start(); err != nil {
		t.Fatal(err)
	}
	if _, err := handleMethod("plugin.quiesce", nil); err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("tcp4", addr)
	if err != nil {
		t.Fatalf("callback port still bound after quiesce: %v", err)
	}
	l.Close()
}

// A refused quiesce keeps serving: active turns still need their callback listener.
func TestRefusedQuiesceKeepsCallbackPort(t *testing.T) {
	addr := freeLoopbackAddr(t)
	t.Setenv("BILI_CALLBACK_ADDR", addr)
	hub.shutdown()
	t.Cleanup(func() { hub.shutdown(); admission.resume() })
	if _, err := hub.start(); err != nil {
		t.Fatal(err)
	}
	if err := admission.begin(); err != nil {
		t.Fatal(err)
	}
	defer admission.end()
	if _, err := handleMethod("plugin.quiesce", nil); err == nil {
		t.Fatal("quiesce succeeded with an active turn")
	}
	if l, err := net.Listen("tcp4", addr); err == nil {
		l.Close()
		t.Fatal("callback port released while a turn was active")
	}
}
