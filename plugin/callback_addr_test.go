package main

import (
	"strings"
	"testing"
)

// A bad BILI_CALLBACK_ADDR must stop registration, not fail every turn later.
func TestRegisterRejectsBadCallbackAddr(t *testing.T) {
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:14001")
	t.Setenv("BILI_CALLER_SCOPE", strings.Repeat("ab", 32))
	for _, addr := range []string{"127.0.0.1", "localhost:14081", "10.0.0.1:14081", "[::1]:14081"} {
		t.Setenv("BILI_CALLBACK_ADDR", addr)
		if _, err := handleMethod("plugin.register", nil); err == nil || !strings.Contains(err.Error(), "BILI_CALLBACK_ADDR") {
			t.Fatalf("%q: err = %v, want a BILI_CALLBACK_ADDR error", addr, err)
		}
	}
	t.Setenv("BILI_CALLBACK_ADDR", "127.0.0.1:14081")
	t.Cleanup(hub.shutdown)
	if _, err := handleMethod("plugin.register", nil); err != nil {
		t.Fatalf("valid address rejected: %v", err)
	}
}
