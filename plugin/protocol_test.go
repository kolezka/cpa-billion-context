package main

import "testing"

func TestOriginalEnvelopeProtocol(t *testing.T) {
	cases := []struct {
		format, body  string
		stream, valid bool
	}{
		{"openai", `{"model":"bc/fixture","messages":[]}`, false, true},
		{"gemini", `{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`, false, true},
		{"gemini", `{"messages":[]}`, false, false},
		{"openai", `{"model":"bc/fixture","messages":[],"stream":null}`, false, true},
		{"openai", `{"model":"bc/fixture","messages":[],"stream":null}`, true, false},
		{"openai", `{"model":"bc/fixture","messages":[],"stream":false}`, false, true},
		{"gemini", `{"contents":[]}`, true, false},
		{"claude", `{"model":"bc/fixture","messages":[{"role":"user","content":"hi"}],"max_tokens":16}`, false, true},
		{"claude", `{"model":"bc/fixture","messages":[]}`, false, false},
		{"claude", `{"model":"bc/fixture","messages":[],"max_tokens":-1}`, false, false},
		{"openai-response", `{"model":"bc/fixture","input":"hi"}`, false, true},
		{"openai-response", `{"model":"bc/fixture","previous_response_id":"resp_a"}`, false, true},
		{"openai-response", `{"model":"bc/fixture","previous_response_id":" "}`, false, false},
		{"openai-response", `{"model":"bc/fixture","previous_response_id":"resp_a","input":{}}`, false, false},
		{"openai-response", `{"model":"bc/fixture","input":"hi","stream":null}`, false, true},
		{"openai-response", `{"model":"bc/fixture","input":"hi","stream":null}`, true, false},
		{"openai-response", `{"model":"bc/fixture","input":"hi","stream":"false"}`, false, false},
		{"openai-response", `{"model":"bc/fixture","input":[],"stream":true}`, true, true},
		{"openai-response", `{"model":"bc/fixture","input":{}}`, false, false},
		{"openai-response", `{"model":"other","input":"hi"}`, false, false},
		{"openai", `{"model":"bc/fixture","input":[]}`, false, false},
		{"openai-response", `{"model":"bc/fixture","messages":[]}`, false, false},
		{"openai-response", `{"model":"bc/fixture","input":[],"stream":false}`, true, false},
	}
	for _, c := range cases {
		_, err := turnProtocol(execRequest{Model: "bc/fixture", OriginalRequest: []byte(c.body), SourceFormat: c.format, Stream: c.stream})
		if (err == nil) != c.valid {
			t.Errorf("format %s, body %s: error %v", c.format, c.body, err)
		}
	}
}
