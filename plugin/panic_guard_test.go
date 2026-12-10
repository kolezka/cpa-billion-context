package main

import (
	"strings"
	"testing"
)

// A panic in the c-shared library would kill the whole host process, so every call is guarded.
func TestCallMethodRecoversPanics(t *testing.T) {
	_, err := callMethod("test.panic", nil, func(string, []byte) ([]byte, error) { panic("boom") })
	if err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("err = %v, want a recovered panic", err)
	}
}

func TestCallMethodPassesResult(t *testing.T) {
	raw, err := callMethod("test.ok", nil, func(string, []byte) ([]byte, error) { return []byte("{}"), nil })
	if err != nil || string(raw) != "{}" {
		t.Fatalf("raw %q err %v", raw, err)
	}
}
