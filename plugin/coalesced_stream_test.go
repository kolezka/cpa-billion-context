package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTypedStreamCoalescedFrames(t *testing.T) {
	stopBlock := "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
	delta := "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n"
	stop := "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
	for _, tc := range []struct {
		name, format, path, payload, terminal string
		valid                                 bool
	}{
		{"all finish frames", "claude", "/v1/messages", stopBlock + delta + stop, "message_stop", true},
		{"delta and stop", "claude", "/v1/messages", delta + stop, "message_stop", true},
		{"CRLF frames", "claude", "/v1/messages", strings.ReplaceAll(delta+stop, "\n", "\r\n"), "message_stop", true},
		{"CR frames", "claude", "/v1/messages", strings.ReplaceAll(delta+stop, "\n", "\r"), "message_stop", true},
		{"comments", "claude", "/v1/messages", ": heartbeat\n\n" + delta + ": ping\n" + stop, "message_stop", true},
		{"missing stop", "claude", "/v1/messages", stopBlock + delta, "message_stop", false},
		{"frame after stop", "claude", "/v1/messages", stop + delta, "message_stop", false},
		{"mismatched event", "claude", "/v1/messages", delta + strings.Replace(stop, "event: message_stop", "event: message_delta", 1), "message_stop", false},
		{"responses finish", "openai-response", "/v1/responses", "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r1\"}}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\"}\n\n", "response.completed", true},
	} {
		for _, doneWithPayload := range []bool{false, true} {
			delivery := "separate done"
			if doneWithPayload {
				delivery = "inline done"
			}
			t.Run(tc.name+"/"+delivery, func(t *testing.T) {
				reads, closes := 0, 0
				host := func(method string, _ any) (json.RawMessage, error) {
					switch method {
					case "host.model.execute_stream":
						return json.RawMessage(`{"status_code":200,"stream_id":"child"}`), nil
					case "host.model.stream_read":
						reads++
						if reads == 1 {
							return json.Marshal(map[string]any{"payload": []byte(tc.payload), "done": doneWithPayload})
						}
						return json.RawMessage(`{"done":true}`), nil
					case "host.model.stream_close":
						closes++
						return json.RawMessage(`{}`), nil
					}
					t.Fatalf("unexpected method %s", method)
					return nil, nil
				}
				request := httptest.NewRequest("POST", tc.path, strings.NewReader(`{"stream":true}`))
				request.Header.Set("Authorization", "Bearer fixture")
				response := httptest.NewRecorder()
				var failure any
				func() {
					defer func() { failure = recover() }()
					bridge(config{"", "fixture"}, wireProtocol{tc.format, tc.path, ""}, "scope", "caller", "Bearer fixture", host).ServeHTTP(response, request)
				}()
				if closes != 1 {
					t.Fatalf("host stream closed %d times", closes)
				}
				if tc.valid {
					if failure != nil {
						t.Fatalf("valid coalesced frames aborted: %v; body=%q", failure, response.Body.String())
					}
					if strings.Count(response.Body.String(), "event: "+tc.terminal+"\n") != 1 {
						t.Fatalf("missing or duplicated terminal: %q", response.Body.String())
					}
					var events [2][]string
					for index, stream := range []string{tc.payload, response.Body.String()} {
						normalized := strings.ReplaceAll(strings.ReplaceAll(stream, "\r\n", "\n"), "\r", "\n")
						for _, line := range strings.Split(normalized, "\n") {
							if name, ok := strings.CutPrefix(line, "event: "); ok {
								events[index] = append(events[index], name)
							}
						}
					}
					if strings.Join(events[0], "\n") != strings.Join(events[1], "\n") {
						t.Fatalf("events lost or reordered: expected %v, got %v", events[0], events[1])
					}
				} else if failure != http.ErrAbortHandler {
					t.Fatalf("invalid stream accepted: %v; body=%q", failure, response.Body.String())
				}
			})
		}
	}
}
