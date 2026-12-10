package main

import (
	"os"
	"strings"
	"testing"
)

func TestScopedSidecarRouting(t *testing.T) {
	const a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	t.Setenv("BILI_CALLER_SCOPE", "")
	t.Setenv("BILI_SIDECAR_URL", "")
	t.Setenv("BILI_SIDECARS_JSON", `{"`+a+`":"http://127.0.0.1:4201","`+b+`":"http://127.0.0.1:4202"}`)
	routes, err := sidecarRoutes()
	if err != nil {
		t.Fatal(err)
	}
	if routes[a].Sidecar != "http://127.0.0.1:4201" || routes[b].Sidecar != "http://127.0.0.1:4202" {
		t.Fatal("caller routing mismatch")
	}
	t.Setenv("BILI_SIDECARS_JSON", `{"`+a+`":"http://127.0.0.1:4201","`+a+`":"http://127.0.0.1:4202"}`)
	if _, err := handleMethod("plugin.register", nil); err == nil {
		t.Fatal("registered ambiguous duplicate caller scope")
	}
	t.Run("equivalent caller endpoints", func(t *testing.T) {
		for _, origin := range []string{"http://127.0.0.1:04201", "http://[::ffff:127.0.0.1]:4201", "http://127.0.0.1:4202"} {
			t.Setenv("BILI_SIDECARS_JSON", `{"`+a+`":"http://127.0.0.1:4201","`+b+`":"`+origin+`"}`)
			_, err := handleMethod("plugin.register", nil)
			if origin == "http://127.0.0.1:4202" {
				if err != nil {
					t.Fatal(err)
				}
			} else if err == nil || err.Error() != "callers cannot share a sidecar endpoint" {
				t.Fatalf("expected shared endpoint rejection for %s, got %v", origin, err)
			}
		}
	})
	t.Run("JSON trailing whitespace", func(t *testing.T) {
		object := `{"` + a + `":"http://127.0.0.1:4201"}`
		for _, suffix := range []string{" \t\r\n", "\u00a0", "\v"} {
			t.Setenv("BILI_SIDECARS_JSON", object+suffix)
			_, err := handleMethod("plugin.register", nil)
			if suffix == " \t\r\n" && err != nil || suffix != " \t\r\n" && err == nil {
				t.Fatalf("unexpected registration outcome for suffix %q: %v", suffix, err)
			}
		}
	})
	for _, suffix := range []string{"?", "#"} {
		t.Run("empty URL delimiter "+suffix, func(t *testing.T) {
			t.Setenv("BILI_SIDECARS_JSON", `{"`+a+`":"http://127.0.0.1:4201`+suffix+`"}`)
			if _, err := handleMethod("plugin.register", nil); err == nil {
				t.Fatal("registered sidecar origin with trailing delimiter")
			}
		})
	}
	for _, v := range []string{`{} {}`, `null`, `{`, `{}`, `{"` + a + `":"http://127.0.0.1:4201","` + b + `":"http://127.0.0.1:4201"}`, `{"short":"http://127.0.0.1:4201"}`} {
		t.Setenv("BILI_SIDECARS_JSON", v)
		if _, err := sidecarRoutes(); err == nil {
			t.Fatal("accepted invalid tenant routes")
		}
	}
}

func TestPluginSettingsAddCallerSidecars(t *testing.T) {
	const a = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	t.Setenv("BILI_SIDECARS_JSON", "")
	os.Unsetenv("BILI_SIDECARS_JSON")
	t.Setenv("BILI_SIDECAR_URL", "")
	t.Setenv("BILI_CALLER_SCOPE", "")
	previous := currentSettings.Load()
	t.Cleanup(func() { currentSettings.Store(previous) })

	settingsOnly := "routing_mode: all\nsidecars:\n  " + a + ": http://127.0.0.1:4201\n  \"" + b + "\": http://127.0.0.1:4202\n"
	if err := registerWithConfig(t, settingsOnly); err != nil {
		t.Fatal(err)
	}
	routes, err := sidecarRoutes()
	if err != nil {
		t.Fatal(err)
	}
	if len(routes) != 2 || routes[a].Sidecar != "http://127.0.0.1:4201" || routes[b].Sidecar != "http://127.0.0.1:4202" {
		t.Fatalf("settings routes = %+v", routes)
	}
	if handled, _ := routeDecision(t, chatRoute("opus-5.5", "openai", b, false, `{"messages":[]}`)); !handled {
		t.Fatal("all mode declined a caller assigned in plugin settings")
	}

	stored := currentSettings.Load()
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:4203")
	t.Setenv("BILI_CALLER_SCOPE", a)
	if err := registerWithConfig(t, settingsOnly); err == nil {
		t.Fatal("accepted a caller scope set in both the environment and plugin settings")
	}
	if currentSettings.Load() != stored {
		t.Fatal("a rejected reconfigure replaced the settings")
	}
	t.Setenv("BILI_CALLER_SCOPE", "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc")
	if err := registerWithConfig(t, settingsOnly); err != nil {
		t.Fatalf("environment caller plus settings callers: %v", err)
	}
	if routes, _ := sidecarRoutes(); len(routes) != 3 {
		t.Fatalf("merged routes = %d; want 3", len(routes))
	}
	for _, bad := range []string{"sidecars:\n  short: http://127.0.0.1:4204\n", "sidecars:\n  " + b + ": http://127.0.0.1:4203\n", "sidecars: [x]\n", "routing_mode: everything\n"} {
		if err := registerWithConfig(t, bad); err == nil {
			t.Fatalf("accepted settings %q", bad)
		}
	}
}

func TestSharedSidecarServesEveryAuthenticatedCaller(t *testing.T) {
	const own = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const other = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	t.Setenv("BILI_SIDECARS_JSON", "")
	os.Unsetenv("BILI_SIDECARS_JSON")
	t.Setenv("BILI_SIDECAR_URL", "")
	t.Setenv("BILI_CALLER_SCOPE", "")
	previous := currentSettings.Load()
	t.Cleanup(func() { currentSettings.Store(previous) })

	if err := registerWithConfig(t, "routing_mode: all\nshared_sidecar: http://127.0.0.1:8791\n"); err != nil {
		t.Fatalf("shared sidecar alone: %v", err)
	}
	for _, scope := range []string{own, other} {
		c, ok, err := sidecarFor(scope)
		if err != nil || !ok || c.Sidecar != "http://127.0.0.1:8791" {
			t.Fatalf("%s: %+v %v %v", scope[:4], c, ok, err)
		}
		if handled, _ := routeDecision(t, chatRoute("opus-5.5", "openai", scope, false, `{"messages":[]}`)); !handled {
			t.Fatalf("all mode declined caller %s with a shared sidecar", scope[:4])
		}
	}
	for _, bad := range []string{"", "short", strings.ToUpper(own)} {
		if _, ok, _ := sidecarFor(bad); ok {
			t.Fatalf("unauthenticated or malformed scope %q got the shared sidecar", bad)
		}
	}

	// An own entry wins, and the shared origin may equal an assigned one.
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:8791")
	t.Setenv("BILI_CALLER_SCOPE", own)
	if err := registerWithConfig(t, "shared_sidecar: http://127.0.0.1:8791\nsidecars:\n  "+other+": http://127.0.0.1:8792\n"); err != nil {
		t.Fatal(err)
	}
	if c, _, _ := sidecarFor(other); c.Sidecar != "http://127.0.0.1:8792" {
		t.Fatalf("own entry lost to the shared sidecar: %s", c.Sidecar)
	}
	if c, ok, _ := sidecarFor("c" + own[1:]); !ok || c.Sidecar != "http://127.0.0.1:8791" {
		t.Fatal("unassigned caller did not get the shared sidecar")
	}

	stored := currentSettings.Load()
	if err := registerWithConfig(t, "shared_sidecar: http://10.0.0.1:8791\n"); err == nil {
		t.Fatal("accepted a non-loopback shared sidecar")
	}
	if currentSettings.Load() != stored {
		t.Fatal("a rejected reconfigure replaced the settings")
	}
}

func TestWithoutSharedSidecarUnassignedCallersStayOff(t *testing.T) {
	t.Setenv("BILI_SIDECARS_JSON", "")
	os.Unsetenv("BILI_SIDECARS_JSON")
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:8791")
	t.Setenv("BILI_CALLER_SCOPE", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	previous := currentSettings.Load()
	t.Cleanup(func() { currentSettings.Store(previous) })
	if err := registerWithConfig(t, "routing_mode: all\n"); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := sidecarFor("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"); ok {
		t.Fatal("unassigned caller got a sidecar without shared_sidecar")
	}
}
