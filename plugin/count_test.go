package main

import (
	"encoding/json"
	"testing"
)

func TestUnsupportedCountIsAvailabilityNeutral(t *testing.T) {
	raw, err := handleMethod("executor.count_tokens", []byte(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	var env envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatal(err)
	}
	if env.OK || env.Error == nil || env.Error.Code != "not_implemented" || env.Error.HTTPStatus != 501 {
		t.Fatalf("unexpected count envelope: %s", raw)
	}
}
