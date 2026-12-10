package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestNativeCredentialContract(t *testing.T) {
	for _, tc := range []struct {
		label, name, key string
		valid            bool
	}{
		{"standard", "abc_K-9", "a", true}, {"max name", strings.Repeat("x", 64), "a", true},
		{"long name", strings.Repeat("x", 65), "a", false}, {"colon", "a:b", "a", false}, {"dot", "a.b", "a", false},
		{"empty key", "a", "", false}, {"space", "a", "a b", false}, {"max key", "a", strings.Repeat("x", 8192), true},
		{"long key", "a", strings.Repeat("x", 8193), false}, {"unicode max", "a", strings.Repeat("\U00010000", 4096), true}, {"unicode long", "a", strings.Repeat("\U00010000", 4097), false},
	} {
		t.Run(tc.label, func(t *testing.T) {
			b, err := json.Marshal(map[string]string{"name": tc.name, "key": tc.key})
			if err != nil {
				t.Fatal(err)
			}
			s := string(b)
			_, err = panelCredentialBody(&s)
			if (err == nil) != tc.valid {
				t.Errorf("accepted=%t, expected=%t", err == nil, tc.valid)
			}
		})
	}
}
