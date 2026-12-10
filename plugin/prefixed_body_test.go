package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// Bili resolves the model row (window, pressure policy, prices) from the request body. With bc/ still
// in the body it falls back to defaults, so the prefix must be gone before Bili sees the turn.
func TestPrefixedTurnShowsBiliUnderlyingModel(t *testing.T) {
	var seen map[string]json.RawMessage
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(raw, &seen); err != nil {
			t.Error(err)
		}
		io.WriteString(w, `{"choices":[]}`)
	}))
	defer sidecar.Close()
	original := `{"messages":[{"role":"user","content":"bc/claude-opus-5-5"}],"model":"bc/claude-opus-5-5","stream":false}`
	req := execRequest{Model: "bc/claude-opus-5-5", SourceFormat: "openai", CallbackID: "fixture", OriginalRequest: []byte(original)}
	if err := runTurn(context.Background(), config{Sidecar: sidecar.URL}, req, nil, func(r *http.Response) error { _, err := io.Copy(io.Discard, r.Body); return err }); err != nil {
		t.Fatal(err)
	}
	if string(seen["model"]) != `"claude-opus-5-5"` {
		t.Fatalf("Bili saw model %s", seen["model"])
	}
	if string(seen["messages"]) != `[{"role":"user","content":"bc/claude-opus-5-5"}]` || string(seen["stream"]) != "false" {
		t.Fatalf("other fields changed: %s %s", seen["messages"], seen["stream"])
	}
}
