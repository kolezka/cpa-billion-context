package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync/atomic"

	"gopkg.in/yaml.v3"
)

const (
	routingPrefix = "prefix"
	routingAll    = "all"
)

// pluginSettings is the plugin's block under plugins.configs.<id> in the host config.
type pluginSettings struct {
	RoutingMode string            `yaml:"routing_mode"`
	Sidecars    map[string]string `yaml:"sidecars"`
	// SharedSidecar serves every authenticated caller without its own entry.
	SharedSidecar string `yaml:"shared_sidecar"`
}

var currentSettings atomic.Pointer[pluginSettings]

func settings() *pluginSettings {
	if s := currentSettings.Load(); s != nil {
		return s
	}
	return &pluginSettings{RoutingMode: routingPrefix}
}

func routingMode() string { return settings().RoutingMode }

var routingModeField = map[string]any{
	"Name":        "routing_mode",
	"Type":        "enum",
	"EnumValues":  []string{routingPrefix, routingAll},
	"Default":     routingPrefix,
	"Description": "prefix: Bili handles only bc/<model> requests. all: Bili also handles every unprefixed request in a format it supports.",
}

var sidecarsField = map[string]any{
	"Name":        "sidecars",
	"Type":        "object",
	"Description": "Caller scope (64 lowercase hex characters) to the origin of that caller's own Bili sidecar. Adds to BILI_SIDECARS_JSON or BILI_CALLER_SCOPE; a scope may appear in only one place.",
}

var sharedSidecarField = map[string]any{
	"Name":        "shared_sidecar",
	"Type":        "string",
	"Description": "Bili origin (http://127.0.0.1:<port>) for every API key without its own sidecars entry. All those keys share one Bili process and its history. Empty: only assigned keys use Bili.",
}

// parseSettings decodes the host's config_yaml, the yaml.v3 encoding of plugins.configs.<id>.
func parseSettings(raw []byte) (*pluginSettings, error) {
	var req struct {
		ConfigYAML []byte `json:"config_yaml"`
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &req); err != nil {
			return nil, err
		}
	}
	s := &pluginSettings{}
	if err := yaml.Unmarshal(req.ConfigYAML, s); err != nil {
		return nil, fmt.Errorf("plugin settings: %w", err)
	}
	if s.RoutingMode == "" {
		s.RoutingMode = routingPrefix
	}
	if s.RoutingMode != routingPrefix && s.RoutingMode != routingAll {
		return nil, fmt.Errorf("routing_mode must be %q or %q, got %q", routingPrefix, routingAll, s.RoutingMode)
	}
	return s, nil
}

func envOn(name string) bool { return os.Getenv(name) == "1" }

// formatEnabled reports whether a turn in this source format and stream mode is enabled.
func formatEnabled(source string, stream bool) bool {
	switch source {
	case "openai", "chat-completions":
		return true
	case "claude":
		return envOn("BILI_EXPERIMENTAL_MESSAGES_JSON") && (!stream || envOn("BILI_EXPERIMENTAL_MESSAGES_STREAM"))
	case "openai-response":
		return envOn("BILI_EXPERIMENTAL_RESPONSES") && (!stream || envOn("BILI_EXPERIMENTAL_RESPONSES_STREAM"))
	case "gemini":
		return envOn("BILI_EXPERIMENTAL_GEMINI_JSON") && (!stream || envOn("BILI_EXPERIMENTAL_GEMINI_STREAM"))
	}
	return false
}

type routeRequest struct {
	SourceFormat, RequestedModel string
	Stream                       bool
	Body                         []byte // base64 on the wire: the host field is []byte
	Metadata                     map[string]any
}

// routeModel claims bc/<model> in every mode and an unprefixed request in "all" mode. Claiming bc/ here
// keeps the prefix working while the host's bc/ catalog is still empty after a cold start. Anything
// Bili cannot run (an unassigned bare caller, a disabled format) stays unhandled for the normal route.
func routeModel(raw []byte) ([]byte, error) {
	var req routeRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, err
	}
	declined := map[string]any{"Handled": false}
	prefixed := strings.HasPrefix(req.RequestedModel, modelPrefix)
	if strings.TrimPrefix(req.RequestedModel, modelPrefix) == "" || !formatEnabled(req.SourceFormat, req.Stream) {
		return okEnvelope(declined)
	}
	// Gemini generateContent and countTokens share one source format and route path, so a bare Gemini
	// request could be a count Bili cannot serve. A bc/ Gemini count reaches the executor either way.
	if !prefixed && (routingMode() != routingAll || req.SourceFormat == "gemini") {
		return okEnvelope(declined)
	}
	// The host routes count_tokens through the same hook, and Bili cannot count. A Messages turn always
	// carries max_tokens; a count request never does.
	if req.SourceFormat == "claude" {
		var body struct {
			MaxTokens json.RawMessage `json:"max_tokens"`
		}
		if json.Unmarshal(req.Body, &body) != nil || len(body.MaxTokens) == 0 {
			return okEnvelope(declined)
		}
	}
	if prefixed {
		// The executor answers an unassigned caller with its own 403, as the catalog route did.
		return okEnvelope(map[string]any{"Handled": true, "TargetKind": "self", "Target": identifier, "Reason": "bili bc/ prefix"})
	}
	scope, _ := req.Metadata["caller_scope"].(string)
	if _, assigned, err := sidecarFor(scope); err != nil || !assigned {
		return okEnvelope(declined)
	}
	return okEnvelope(map[string]any{"Handled": true, "TargetKind": "self", "Target": identifier, "Reason": "bili routing_mode=all"})
}
