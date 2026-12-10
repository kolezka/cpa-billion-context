package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestSidebarResource(t *testing.T) {
	scope := strings.Repeat("ab", 32)
	origin := "http://127.0.0.1:14567"
	t.Setenv("BILI_CALLER_SCOPE", scope)
	t.Setenv("BILI_SIDECAR_URL", origin)
	call := func(method string, dst any) {
		t.Helper()
		b, err := handleMethod(method, nil)
		if err != nil {
			t.Fatal(err)
		}
		var e envelope
		if err := json.Unmarshal(b, &e); err != nil || !e.OK {
			t.Fatalf("%s: %s", method, b)
		}
		if err := json.Unmarshal(e.Result, dst); err != nil {
			t.Fatal(err)
		}
	}
	var reg struct {
		Metadata     struct{ GitHubRepository string }
		Capabilities struct {
			Management bool `json:"management_api"`
		}
	}
	call("plugin.register", &reg)
	if want := "https://github.com/kolezka/cpa-billion-context"; reg.Metadata.GitHubRepository != want {
		t.Fatalf("registered GitHub repository = %q; want %q", reg.Metadata.GitHubRepository, want)
	}
	if !reg.Capabilities.Management {
		t.Fatal("management capability missing")
	}
	var menus struct{ Resources []struct{ Menu, Path string } }
	call("management.register", &menus)
	if len(menus.Resources) != 1 || menus.Resources[0].Menu != "Bili" || menus.Resources[0].Path != "/ui" {
		t.Fatal(menus)
	}
	var reply struct {
		StatusCode int
		Headers    http.Header
	}
	b, err := handleMethod("management.handle", []byte(`{"Method":"GET","Path":"/v0/resource/plugins/bili-executor/ui"}`))
	var response envelope
	if err != nil || json.Unmarshal(b, &response) != nil || json.Unmarshal(response.Result, &reply) != nil {
		t.Fatal("invalid public resource response")
	}
	if reply.StatusCode != 404 || reply.Headers.Get("Location") != "" {
		t.Fatal(reply)
	}
	t.Setenv("BILI_CALLER_SCOPE", "")
	t.Setenv("BILI_SIDECAR_URL", "")
	t.Setenv("BILI_SIDECARS_JSON", `{"`+scope+`":"`+origin+`"}`)
	call("plugin.reconfigure", &reg)
	if reg.Capabilities.Management {
		t.Fatal("scoped mode advertised a shared admin UI")
	}
	if _, err := handleMethod("management.handle", nil); err == nil {
		t.Fatal("scoped mode returned a sidecar")
	}
}
