package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
)

// Each assigned caller must have an independently provisioned Bili process and state root. Callers without an
// entry may share shared_sidecar, which the operator opts into knowing they share one history store.
func sidecarRoutes() (map[string]config, error) { return sidecarRoutesFor(settings()) }

// sidecarFor returns the caller's own sidecar, else the shared one for an authenticated caller.
func sidecarFor(scope string) (config, bool, error) {
	s := settings()
	routes, err := sidecarRoutesFor(s)
	if err != nil {
		return config{}, false, err
	}
	if c, ok := routes[scope]; ok {
		return c, true, nil
	}
	if s.SharedSidecar == "" || !validScope(scope) {
		return config{}, false, nil
	}
	return config{Sidecar: s.SharedSidecar}, true, nil
}

func validScope(scope string) bool {
	b, err := hex.DecodeString(scope)
	return err == nil && len(b) == 32 && strings.ToLower(scope) == scope
}

func sidecarRoutesFor(s *pluginSettings) (map[string]config, error) {
	endpoints := map[string]string{}
	if raw, present := os.LookupEnv("BILI_SIDECARS_JSON"); present {
		if os.Getenv("BILI_SIDECAR_URL") != "" || os.Getenv("BILI_CALLER_SCOPE") != "" {
			return nil, errors.New("choose a single sidecar or scoped sidecar map")
		}
		decoder := json.NewDecoder(strings.NewReader(raw))
		opening, err := decoder.Token()
		if err != nil || opening != json.Delim('{') {
			return nil, errors.New("expected BILI_SIDECARS_JSON object")
		}
		for decoder.More() {
			key, err := decoder.Token()
			scope, ok := key.(string)
			if err != nil || !ok {
				return nil, errors.New("invalid caller scope key")
			}
			if _, duplicate := endpoints[scope]; duplicate {
				return nil, errors.New("duplicate caller scope")
			}
			var origin string
			if err := decoder.Decode(&origin); err != nil {
				return nil, errors.New("expected sidecar origin string")
			}
			endpoints[scope] = origin
		}
		closing, err := decoder.Token()
		if err != nil || closing != json.Delim('}') || len(endpoints) == 0 || strings.Trim(raw[decoder.InputOffset():], " \t\r\n") != "" {
			return nil, errors.New("expected nonempty BILI_SIDECARS_JSON object")
		}
	} else if os.Getenv("BILI_CALLER_SCOPE") != "" || os.Getenv("BILI_SIDECAR_URL") != "" || len(s.Sidecars) == 0 && s.SharedSidecar == "" {
		endpoints[os.Getenv("BILI_CALLER_SCOPE")] = os.Getenv("BILI_SIDECAR_URL")
	}
	for scope, origin := range s.Sidecars {
		if _, duplicate := endpoints[scope]; duplicate {
			return nil, errors.New("caller scope set in both the environment and plugin settings")
		}
		endpoints[scope] = origin
	}
	routes := make(map[string]config, len(endpoints))
	seen := map[string]bool{}
	for scope, origin := range endpoints {
		if !validScope(scope) {
			return nil, errors.New("invalid caller scope")
		}
		c := config{Sidecar: origin}
		if err := c.validate(); err != nil {
			return nil, err
		}
		u, _ := url.Parse(origin)
		port, err := strconv.Atoi(u.Port())
		if err != nil || port < 1 || port > 65535 {
			return nil, errors.New("invalid sidecar port")
		}
		address := net.JoinHostPort(net.ParseIP(u.Hostname()).String(), strconv.Itoa(port))
		if seen[address] {
			return nil, errors.New("callers cannot share a sidecar endpoint")
		}
		seen[address] = true
		routes[scope] = c
	}
	if s.SharedSidecar != "" {
		if err := (config{Sidecar: s.SharedSidecar}).validate(); err != nil {
			return nil, errors.New("shared_sidecar: " + err.Error())
		}
	}
	return routes, nil
}
