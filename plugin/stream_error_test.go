package main

import (
	"encoding/json"
	"testing"
)

func TestClaudeStreamErrorMirrorsHostFrame(t *testing.T) {
	decode := func(frame []byte) (string, string) {
		var v struct {
			Type  string
			Error struct{ Type, Message string }
		}
		if json.Unmarshal(frame, &v) != nil || v.Type != "error" {
			t.Fatalf("bad frame %s", frame)
		}
		return v.Error.Type, v.Error.Message
	}
	if typ, msg := decode(claudeStreamError("upstream stream closed before message_stop", "Bearer n")); typ != "api_error" || msg != "upstream stream closed before message_stop" {
		t.Fatalf("plain: %s %s", typ, msg)
	}
	if typ, msg := decode(claudeStreamError(`{"error":{"type":"overloaded_error","message":"busy"}}`, "Bearer n")); typ != "overloaded_error" || msg != "busy" {
		t.Fatalf("json: %s %s", typ, msg)
	}
	for _, raw := range []string{"", "token secret-nonce leaked", "line\nbreak", `{"not":"provider"}`} {
		if frame := claudeStreamError(raw, "Bearer secret-nonce"); frame != nil {
			t.Fatalf("%q produced %s", raw, frame)
		}
	}
}
