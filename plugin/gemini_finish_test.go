package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGeminiUnspecifiedFinish(t *testing.T) {
	const pending = `{"candidates":[{"index":0,"finishReason":"FINISH_REASON_UNSPECIFIED","content":{"parts":[{"text":"part"}]}}]}`
	const stop = `{"candidates":[{"index":0,"finishReason":"STOP"}]}`
	for _, complete := range []bool{false, true} {
		frames := []string{pending}
		if complete {
			frames = append(frames, stop)
		}
		consumed, closed := 0, 0
		host := func(method string, _ any) (json.RawMessage, error) {
			switch method {
			case "host.model.execute_stream":
				return json.RawMessage(`{"status_code":200,"stream_id":"id"}`), nil
			case "host.model.stream_read":
				frame := frames[consumed]
				consumed++
				return json.Marshal(map[string]any{"payload": []byte(frame), "done": consumed == len(frames)})
			case "host.model.stream_close":
				closed++
				return json.RawMessage(`{}`), nil
			default:
				panic(method)
			}
		}
		path := "/v1beta/models/fixture:streamGenerateContent?alt=sse"
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", path, strings.NewReader(`{}`))
		r.Header.Set("Authorization", "Bearer local")
		var failure any
		func() {
			defer func() { failure = recover() }()
			bridge(config{"", "fixture"}, wireProtocol{"gemini", path, ""}, "scope", "caller", "Bearer local", host).ServeHTTP(w, r)
		}()
		if closed != 1 || consumed != len(frames) || !strings.Contains(w.Body.String(), pending) || strings.Contains(w.Body.String(), stop) != complete || (complete && failure != nil) || (!complete && failure != http.ErrAbortHandler) {
			t.Errorf("complete=%v reads=%d closes=%d abort=%v body=%s", complete, consumed, closed, failure, w.Body.String())
		}
	}
}
