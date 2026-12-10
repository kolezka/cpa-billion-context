package main

import "testing"

func TestSidecarEventStreamMediaType(t *testing.T) {
	for _, tc := range []struct {
		value string
		valid bool
	}{
		{"text/event-stream", true}, {"Text/Event-Stream; charset=UTF-8", true}, {"text/event-stream-extra", false}, {"text/event-stream; charset", false}, {"application/json", false}, {"", false},
	} {
		if got := isEventStream(tc.value); got != tc.valid {
			t.Errorf("media type %q: got %v, want %v", tc.value, got, tc.valid)
		}
	}
}
