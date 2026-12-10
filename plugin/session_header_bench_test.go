package main

import "testing"

// The host calls the interceptor once per response (stream header-init or execution response)
// and once per stream chunk; chunk calls return early. These bound the plugin-side cost.
func BenchmarkInterceptSessionHeader(b *testing.B) {
	header := []byte(`{"Kind":"execution","ChunkIndex":-1,"ResponseHeaders":{"Content-Type":["text/event-stream"],"X-Cpa-Bili-Session":["fixture-session"]}}`)
	chunk := []byte(`{"Kind":"execution","ChunkIndex":7,"ResponseHeaders":{"Content-Type":["text/event-stream"]}}`)
	b.Run("header-init", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			if _, err := interceptSessionHeader("response.intercept_stream_chunk", header); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("payload-chunk", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			if _, err := interceptSessionHeader("response.intercept_stream_chunk", chunk); err != nil {
				b.Fatal(err)
			}
		}
	})
}
