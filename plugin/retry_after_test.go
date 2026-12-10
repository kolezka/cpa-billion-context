package main

import (
	"testing"
	"time"
)

func TestRetryDelay(t *testing.T) {
	now := time.Date(2026, 11, 26, 12, 0, 0, 250000000, time.UTC)
	for value, want := range map[string]int{"17": 17, "Thu, 26 Nov 2026 12:00:17 GMT": 17, "Thu, 26 Nov 2026 11:59:59 GMT": 0, "tomorrow": 0, "-3": 0, "999999999999999999999": 0} {
		if got := retryDelay(value, now); got != want {
			t.Errorf("retryDelay(%q) = %d, want %d", value, got, want)
		}
	}
}
