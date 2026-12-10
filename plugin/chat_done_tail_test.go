package main

import (
	"net/http"
	"testing"
)

// The host's Chat handler stops at the first error chunk, so the [DONE] that Bili sends after
// its own error never reaches the client. The handler writes `data: <chunk>\n\n`, so appending
// the marker to Bili's error chunk yields Bili's exact bytes: `data: <error>\n\ndata: [DONE]\n\n`.
func TestChatBiliErrorChunkCarriesDone(t *testing.T) {
	bili := http.Header{sessionHeader: {"sess-1"}}
	errChunk := `{"error":{"type":"server_error","code":"upstream_error","message":"[acp-proxy: upstream stream truncated (no completion event)]"}}`
	got := interceptResult(t, "response.intercept_stream_chunk", map[string]any{"ChunkIndex": 3, "SourceFormat": "openai", "ResponseHeaders": bili, "Body": []byte(errChunk)})
	if want := errChunk + "\n\ndata: [DONE]"; string(got.Body) != want {
		t.Fatalf("error chunk body = %q, want %q", got.Body, want)
	}
	// Content chunks, errors Bili did not author, other formats and non-Bili streams stay untouched.
	for _, req := range []map[string]any{
		{"ChunkIndex": 2, "SourceFormat": "openai", "ResponseHeaders": bili, "Body": []byte(`{"choices":[{"index":0,"delta":{"content":"[acp-proxy: x"}}]}`)},
		{"ChunkIndex": 2, "SourceFormat": "openai", "ResponseHeaders": bili, "Body": []byte(`{"error":{"type":"server_error","code":"internal_server_error","message":"upstream closed"}}`)},
		{"ChunkIndex": 3, "SourceFormat": "openai-response", "ResponseHeaders": bili, "Body": []byte(errChunk)},
		{"ChunkIndex": 3, "SourceFormat": "openai", "ResponseHeaders": http.Header{}, "Body": []byte(errChunk)},
	} {
		if got := interceptResult(t, "response.intercept_stream_chunk", req); len(got.Body) != 0 || len(got.Headers) != 0 || len(got.ClearHeaders) != 0 {
			t.Fatalf("%v: unexpected change %+v", req, got)
		}
	}
}
