package main

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestLiveCatalog(t *testing.T) {
	for _, tc := range []struct{ name, format, input, want string }{
		{"empty", "openai", `{"object":"list","data":[]}`, `{"object":"list","data":[]}`},
		{"added after startup", "openai", `{"data":[{"id":"provider/GPT-6.3-Astra","created":9007199254740993}],"object":"list"}`, `{"data":[{"id":"provider/GPT-6.3-Astra","created":9007199254740993},{"id":"bc/provider/GPT-6.3-Astra","created":9007199254740993}],"object":"list"}`},
		{"removed", "openai", `{"data":[{"id":"bc/provider/GPT-6.3-Astra"}]}`, `{"data":[]}`},
		{"duplicates", "openai", `{"data":[{"id":"bc/bc/X"},{"id":"X"},{"id":"X"},{"id":"bc/X"},{"id":"bc/X"}]}`, `{"data":[{"id":"X"},{"id":"X"},{"id":"bc/X"}]}`},
		{"claude cloaked", "claude", `{"data":[{"id":"claude-fable-5-dd-artsA","display_name":"Astra"},{"id":"claude-fable-5-dd-artsA/cb"}],"first_id":"claude-fable-5-dd-artsA","last_id":"claude-fable-5-dd-artsA/cb","has_more":false}`, `{"data":[{"id":"claude-fable-5-dd-artsA","display_name":"Astra"},{"id":"bc/Astra","display_name":"bc/Astra"}],"first_id":"claude-fable-5-dd-artsA","last_id":"bc/Astra","has_more":false}`},
		{"codex", "openai", `{"models":[{"slug":"gpt-6.3-astra","priority":2,"display_name":"Astra"}]}`, `{"models":[{"slug":"gpt-6.3-astra","priority":2,"display_name":"Astra"},{"slug":"bc/gpt-6.3-astra","priority":2,"display_name":"bc/Astra"}]}`},
		{"gemini", "gemini", `{"models":[{"name":"models/gemini/Pro","supportedGenerationMethods":["generateContent"]}]}`, `{"models":[{"name":"models/gemini/Pro","supportedGenerationMethods":["generateContent"]},{"name":"models/bc/gemini/Pro","supportedGenerationMethods":["generateContent"]}]}`},
		{"grok", "openai", `{"data":[{"id":"X","model":"X","name":"Example"}]}`, `{"data":[{"id":"X","model":"X","name":"Example"},{"id":"bc/X","model":"bc/X","name":"bc/Example"}]}`},
		{"unknown", "openai", `{"models":[{"name":"unknown"}]}`, `{"models":[{"name":"unknown"}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := []byte(tc.input)
			decode := func(s string) any {
				t.Helper()
				d := json.NewDecoder(strings.NewReader(s))
				d.UseNumber()
				var v any
				if err := d.Decode(&v); err != nil {
					t.Fatal(err)
				}
				return v
			}
			for range 2 {
				res := interceptResult(t, "response.intercept_after", map[string]any{"Kind": "model_list", "SourceFormat": tc.format, "Body": body})
				if res.Body != nil {
					body = res.Body
				}
				if !reflect.DeepEqual(decode(string(body)), decode(tc.want)) {
					t.Fatalf("catalog = %s; want %s", body, tc.want)
				}
			}
		})
	}
}
