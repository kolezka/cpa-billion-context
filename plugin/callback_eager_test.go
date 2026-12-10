package main

import (
	"net"
	"strings"
	"testing"
	"time"
)

func registerFixture(t *testing.T, addr string) {
	t.Helper()
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:14001")
	t.Setenv("BILI_CALLER_SCOPE", strings.Repeat("ab", 32))
	t.Setenv("BILI_CALLBACK_ADDR", addr)
	hub.shutdown()
	t.Cleanup(hub.shutdown)
}

// Operators check the pinned port right after a host restart, so it must be open before the first turn.
func TestRegisterOpensPinnedCallbackListener(t *testing.T) {
	addr := freeLoopbackAddr(t)
	registerFixture(t, addr)
	if _, err := handleMethod("plugin.register", nil); err != nil {
		t.Fatal(err)
	}
	conn, err := net.DialTimeout("tcp4", addr, time.Second)
	if err != nil {
		t.Fatalf("callback port %s not listening after register: %v", addr, err)
	}
	conn.Close()
}

// During a hot reload the old image may still hold the port; registration must not fail, and a later turn retries.
func TestRegisterToleratesBusyCallbackPort(t *testing.T) {
	busy, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	registerFixture(t, busy.Addr().String())
	if _, err := handleMethod("plugin.register", nil); err != nil {
		t.Fatalf("register failed on a busy callback port: %v", err)
	}
	busy.Close()
	if _, err := hub.start(); err != nil {
		t.Fatalf("hub did not start once the port was freed: %v", err)
	}
}
