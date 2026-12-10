package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"testing"
)

func catalogIDs(t *testing.T, call hostCall) []string {
	t.Helper()
	body, err := handleMethodWithHost("model.static", nil, call)
	if err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Result struct{ Models []struct{ ID string } }
	}
	if err := json.Unmarshal(body, &reply); err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, model := range reply.Result.Models {
		ids = append(ids, model.ID)
	}
	return ids
}

func TestCatalogAdvertisesEveryHostModelWithPrefix(t *testing.T) {
	var asked any
	call := func(method string, req any) (json.RawMessage, error) {
		if method != "host.auth.models" {
			t.Fatalf("unexpected host call %s", method)
		}
		asked = req
		return json.RawMessage(`{"credentials":[
			{"id":"a","models":["opus-5.5","gpt-fixture"]},
			{"id":"b","models":["gpt-fixture","bc/opus-5.5",""," padded","gemini/2.5 pro"]}]}`), nil
	}
	if want := []string{"bc/gemini/2.5 pro", "bc/gpt-fixture", "bc/opus-5.5"}; !slices.Equal(catalogIDs(t, call), want) {
		t.Fatalf("advertised IDs = %v; want %v", catalogIDs(t, call), want)
	}
	if got, _ := json.Marshal(asked); string(got) != `{"auth_index":""}` {
		t.Fatalf("host.auth.models request = %s; want every credential", got)
	}
}

func TestCatalogFailsWhenHostCannotListModels(t *testing.T) {
	call := func(string, any) (json.RawMessage, error) { return nil, errors.New("host down") }
	if _, err := handleMethodWithHost("model.static", nil, call); err == nil {
		t.Fatal("catalog hid a host callback failure")
	}
}

func registerWithConfig(t *testing.T, configYAML string) error {
	t.Helper()
	raw, _ := json.Marshal(map[string]string{"config_yaml": base64.StdEncoding.EncodeToString([]byte(configYAML))})
	_, err := handleMethod("plugin.register", raw)
	return err
}

func withRoutingMode(t *testing.T, mode string) {
	t.Helper()
	previous := currentSettings.Load()
	currentSettings.Store(&pluginSettings{RoutingMode: mode})
	t.Cleanup(func() { currentSettings.Store(previous) })
}

func TestRegisterReadsRoutingMode(t *testing.T) {
	t.Setenv("BILI_SIDECARS_JSON", "")
	os.Unsetenv("BILI_SIDECARS_JSON")
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:4201")
	t.Setenv("BILI_CALLER_SCOPE", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	withRoutingMode(t, routingPrefix)
	for _, tc := range []struct{ yaml, want string }{
		{"enabled: true\nrouting_mode: all\n", routingAll},
		{"routing_mode: \"prefix\" # default\n", routingPrefix},
		{"enabled: true\n", routingPrefix},
		{"routing_mode: 'all'\n", routingAll},
		{"\"routing_mode\": all\n", routingAll},
		{"{enabled: true, routing_mode: all}\n", routingAll},
	} {
		if err := registerWithConfig(t, tc.yaml); err != nil {
			t.Fatalf("%q: %v", tc.yaml, err)
		}
		if routingMode() != tc.want {
			t.Fatalf("%q: routing mode = %q; want %q", tc.yaml, routingMode(), tc.want)
		}
	}
	if err := registerWithConfig(t, "routing_mode: everything\n"); err == nil {
		t.Fatal("registered an unknown routing mode")
	}
	if routingMode() != routingAll {
		t.Fatalf("a rejected reconfigure changed the mode to %q", routingMode())
	}
}

func TestRegisterDeclaresRoutingModeSetting(t *testing.T) {
	t.Setenv("BILI_SIDECARS_JSON", "")
	os.Unsetenv("BILI_SIDECARS_JSON")
	t.Setenv("BILI_SIDECAR_URL", "http://127.0.0.1:4201")
	t.Setenv("BILI_CALLER_SCOPE", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	withRoutingMode(t, routingPrefix)
	body, err := handleMethod("plugin.register", nil)
	if err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Result struct {
			Metadata struct {
				ConfigFields []struct {
					Name, Type, Default string
					EnumValues          []string
				}
			}
			Capabilities struct {
				ModelRouter bool `json:"model_router"`
			}
		}
	}
	if err := json.Unmarshal(body, &reply); err != nil {
		t.Fatal(err)
	}
	fields := reply.Result.Metadata.ConfigFields
	if len(fields) != 3 || fields[2].Name != "shared_sidecar" || fields[2].Type != "string" || fields[0].Name != "routing_mode" || fields[0].Type != "enum" || fields[0].Default != routingPrefix || !slices.Equal(fields[0].EnumValues, []string{routingPrefix, routingAll}) || fields[1].Name != "sidecars" || fields[1].Type != "object" {
		t.Fatalf("config fields = %+v", fields)
	}
	if !reply.Result.Capabilities.ModelRouter {
		t.Fatal("model_router capability is not declared")
	}
}
