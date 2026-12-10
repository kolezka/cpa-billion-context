package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
)

const panelRoute = "/plugins/bili-executor/panel"
const maxPanelBytes = 8 << 20
const maxPanelActionBytes = 64 << 10

// Per-session views are parsed by panelSessionRead, not this list.
var panelReads = regexp.MustCompile(`^/__bili/($|overview|health|sessions|status|logs|diagnostics|pricing|cache-report|session-report|config|packs|packs/templates|packs/user/[A-Za-z0-9][A-Za-z0-9._-]{0,127}|changelog|blog|update/state|upstream|resign)$`)
var panelNoticeID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$`)

// Bili's own user-pack route is /^[A-Za-z0-9][A-Za-z0-9._-]*$/; the panel also bounds it and refuses "..".
var panelPackName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
var panelCredentialName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)

// Release versions only: numeric core, optional SemVer prerelease, no build metadata.
var panelVersion = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$`)

// Bili session ids are client-chosen header values plus derived suffixes such as
// "|sub:<tag>:t:<lane>", so allow bounded printable ASCII. Values are only ever
// re-encoded into JSON or a query string, and Bili matches them exactly.
var panelSessionID = regexp.MustCompile(`^[\x21-\x7E]{1,512}$`)

// Completed dashboard reads must release their sockets so a sidecar update can drain.
var panelHTTP = &http.Client{Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}, Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func panelReply(status int, kind string, body []byte) ([]byte, error) {
	return okEnvelope(map[string]any{"StatusCode": status, "Headers": http.Header{"Content-Type": {kind}, "Cache-Control": {"no-store"}, "X-Content-Type-Options": {"nosniff"}, "Content-Security-Policy": {"default-src 'none'; frame-ancestors 'self'"}}, "Body": body})
}

// The Bili UI shows the "error" field of a JSON reply in its toast.
func panelError(status int, message string) ([]byte, error) {
	b, _ := json.Marshal(map[string]string{"error": message})
	return panelReply(status, "text/plain; charset=utf-8", b)
}

func servePanel(raw []byte, origin string) ([]byte, error) {
	var req struct {
		Method, Path string
		Query        url.Values
		Body         []byte
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, err
	}
	// A public menu resource and protected management routes share this ABI callback.
	if req.Path != "/v0/management"+panelRoute || (req.Method != "GET" && req.Method != "POST") {
		return panelReply(404, "text/plain", []byte("Use the Bili-enabled Management Center."))
	}
	if req.Method == "POST" {
		return servePanelAction(req.Body, origin)
	}
	target, err := url.ParseRequestURI(req.Query.Get("target"))
	if err != nil || target.IsAbs() || target.Host != "" || strings.Contains(target.RawQuery, "#") {
		return panelReply(400, "text/plain", []byte("Unsupported panel read"))
	}
	if target.RawPath == "" && target.Path == panelLogRoute {
		return logDownloadPage(origin, target)
	}
	uri, ok := panelSessionRead(target)
	if !ok {
		if target.RawPath != "" || !panelReads.MatchString(target.Path) || strings.Contains(target.Path, "..") {
			return panelReply(400, "text/plain", []byte("Unsupported panel read"))
		}
		uri = target.RequestURI()
	}
	r, _ := http.NewRequest("GET", origin+uri, nil)
	return panelForward(panelHTTP, r, "Bili is unavailable")
}

// panelSessionRead accepts /__bili/sessions/<escaped id>/<view> for persona ids
// such as "agent:main:main|sub:...". It decodes the id once and forwards it
// re-escaped. Ids with a slash, backslash or percent sign stay unsupported here,
// so a decoded id can never add a path segment.
func panelSessionRead(target *url.URL) (string, bool) {
	parts := strings.Split(target.EscapedPath(), "/")
	if len(parts) != 5 || parts[0] != "" || parts[1] != "__bili" || parts[2] != "sessions" {
		return "", false
	}
	switch parts[4] {
	case "detail", "tree", "message", "block-content":
	default:
		return "", false
	}
	id, err := url.PathUnescape(parts[3])
	if err != nil || id == "." || id == ".." || strings.ContainsAny(id, `/\%`) || !panelSessionID.MatchString(id) {
		return "", false
	}
	uri := "/__bili/sessions/" + url.PathEscape(id) + "/" + parts[4]
	if target.RawQuery != "" {
		uri += "?" + target.RawQuery
	}
	return uri, true
}

func panelForward(client *http.Client, r *http.Request, unavailable string) ([]byte, error) {
	res, err := client.Do(r)
	if err != nil {
		// Transport errors can quote request details, so only a fixed message is returned.
		if r.Method != "GET" {
			return panelError(502, unavailable)
		}
		return panelReply(502, "text/plain", []byte(unavailable))
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 && res.StatusCode < 400 {
		return panelReply(502, "text/plain", []byte("Unexpected Bili redirect"))
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, maxPanelBytes+1))
	if err != nil || len(b) > maxPanelBytes {
		return panelReply(502, "text/plain", []byte("Incomplete or oversized Bili response"))
	}
	// Always transport data as text; only the sandboxed client may render the UI.
	return panelReply(res.StatusCode, "text/plain; charset=utf-8", b)
}

// servePanelAction forwards one allowlisted Bili write with a checked body.
// Without BILI_MC_* only a reduced legacy set goes over the plain loopback
// origin. With it, every write uses the mutual TLS link and the broader set is
// available. A partial or broken setup refuses every write.
func servePanelAction(raw []byte, origin string) ([]byte, error) {
	if len(raw) > maxPanelActionBytes {
		return panelError(413, "Panel action is too large")
	}
	var action struct {
		Method, Target string
		Body           *string
	}
	// encoding/json matches keys case-insensitively and keeps the last duplicate, so check exact keys first.
	fields, ok := panelObject(raw, []string{"method", "target"}, []string{"body"})
	if !ok || json.Unmarshal(fields["method"], &action.Method) != nil || json.Unmarshal(fields["target"], &action.Target) != nil || (fields["body"] != nil && json.Unmarshal(fields["body"], &action.Body) != nil) {
		return panelError(400, "Malformed panel action")
	}
	target, err := url.ParseRequestURI(action.Target)
	if err != nil || target.IsAbs() || target.Host != "" || target.RawPath != "" || strings.Contains(action.Target, "#") || path.Clean(target.Path) != target.Path || !strings.HasPrefix(target.Path, "/__bili/") {
		return panelError(400, "Unsupported panel target")
	}
	if action.Body != nil && strictJSON(*action.Body) != nil {
		return panelError(400, "Panel action body must be one JSON value without duplicate keys")
	}
	link, err := loadManagementLink(origin)
	if err != nil {
		return panelError(503, err.Error())
	}
	mtls := link != nil
	// check validates the body; needsMTLS marks actions outside the legacy set.
	var check func() ([]byte, error)
	needsMTLS := false
	query := ""
	switch action.Method + " " + target.Path {
	case "PUT /__bili/config":
		check = func() ([]byte, error) { return panelConfigBody(action.Body, mtls) }
	case "POST /__bili/notices/dismiss", "POST /__bili/host-plugins/dismiss":
		check = func() ([]byte, error) { return panelSingleField(action.Body, "id", panelNoticeID) }
	case "POST /__bili/storage/split-brain/ack":
		check = func() ([]byte, error) { return panelSingleField(action.Body, "sessionId", panelSessionID) }
	case "POST /__bili/conflicts/clear":
		if target.RawQuery == "" {
			// The global ledger wipe needs the authenticated link.
			needsMTLS = true
			check = func() ([]byte, error) { return nil, panelNoBody(action.Body, "Conflict clear takes no body") }
			break
		}
		q, qerr := url.ParseQuery(target.RawQuery)
		if qerr != nil || len(q) != 1 || len(q["session"]) != 1 || !panelSessionID.MatchString(q.Get("session")) || action.Body != nil {
			return panelError(400, "Conflict clear needs exactly one valid session and no body")
		}
		query = "?session=" + url.QueryEscape(q.Get("session"))
		if mtls {
			// Match encodeURIComponent used by the native dashboard and management listener.
			query = strings.NewReplacer("%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*").Replace(query)
		}
		check = func() ([]byte, error) { return nil, nil }
	case "POST /__bili/update/check":
		needsMTLS = true
		check = func() ([]byte, error) {
			// Bili ignores this body; its UI sends an empty object.
			if action.Body != nil && *action.Body != "{}" {
				var empty map[string]json.RawMessage
				if json.Unmarshal([]byte(*action.Body), &empty) != nil || empty == nil || len(empty) != 0 {
					return nil, errors.New("Update check takes an empty JSON object")
				}
			}
			return []byte("{}"), nil
		}
	case "POST /__bili/update/install":
		needsMTLS = true
		check = func() ([]byte, error) { return panelVersionBody(action.Body) }
	case "POST /__bili/upstream/test":
		needsMTLS = true
		check = func() ([]byte, error) { return nil, panelNoBody(action.Body, "Upstream test takes no body") }
	case "PUT /__bili/external-summary/credential":
		needsMTLS = true
		check = func() ([]byte, error) { return panelCredentialBody(action.Body) }
	default:
		name, isPack := strings.CutPrefix(target.Path, "/__bili/packs/user/")
		if !isPack || strings.Contains(name, "/") || (action.Method != "PUT" && action.Method != "DELETE") {
			return panelError(403, "This request does not match a registered Bili dashboard action")
		}
		needsMTLS = true
		check = func() ([]byte, error) {
			if !panelPackName.MatchString(name) || strings.Contains(name, "..") {
				return nil, errors.New("Pack names start with a letter or digit, use only letters, digits, dot, underscore and dash, and cannot contain \"..\"")
			}
			if action.Method == "DELETE" {
				return nil, panelNoBody(action.Body, "Pack delete takes no body")
			}
			return panelPackBody(action.Body)
		}
	}
	if needsMTLS && !mtls {
		return panelError(403, panelNeedsMTLS)
	}
	body, err := check()
	if errors.Is(err, errPanelNeedsMTLS) {
		return panelError(403, panelNeedsMTLS)
	}
	if errors.Is(err, errPanelUnsupported) {
		return panelError(403, "The Bili configuration request contains fields this action cannot change")
	}
	if err != nil {
		return panelError(400, err.Error())
	}
	if query == "" && target.RawQuery != "" {
		return panelError(400, "This panel action takes no query")
	}
	client, base, unavailable := panelHTTP, origin, "Bili is unavailable"
	if mtls {
		client, base, unavailable = link.client, link.origin, "Bili Management Center mTLS connection failed"
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	r, _ := http.NewRequest(action.Method, base+target.Path+query, reader)
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	return panelForward(client, r, unavailable)
}

const panelNeedsMTLS = "This action needs the Bili Management Center mTLS link. " + managementSetup + " for this sidecar."

var errPanelNeedsMTLS = errors.New("needs mTLS")

func panelNoBody(raw *string, message string) error {
	if raw != nil {
		return errors.New(message)
	}
	return nil
}

func panelVersionBody(raw *string) ([]byte, error) {
	var fields map[string]json.RawMessage
	var version string
	if raw == nil || json.Unmarshal([]byte(*raw), &fields) != nil || len(fields) != 1 || json.Unmarshal(fields["version"], &version) != nil || len(version) > 64 || !panelVersion.MatchString(version) {
		return nil, errors.New(`expected { "version": "<major>.<minor>.<patch>[-prerelease]" }`)
	}
	return json.Marshal(map[string]string{"version": version})
}

// panelCredentialBody re-encodes { name, key }. Its errors never quote the key.
func panelCredentialBody(raw *string) ([]byte, error) {
	shape := errors.New(`expected { "name": "<credential name>", "key": "<value>" | null } with a single-line value`)
	if raw == nil {
		return nil, shape
	}
	fields, ok := panelObject([]byte(*raw), []string{"name", "key"}, nil)
	var cred struct {
		Name string  `json:"name"`
		Key  *string `json:"key"`
	}
	if !ok || json.Unmarshal(fields["name"], &cred.Name) != nil || !panelCredentialName.MatchString(cred.Name) || json.Unmarshal(fields["key"], &cred.Key) != nil {
		return nil, shape
	}
	if cred.Key != nil && (*cred.Key == "" || len(utf16.Encode([]rune(*cred.Key))) > 8192 || strings.ContainsFunc(*cred.Key, func(r rune) bool { return r <= 0x20 || r == 0x7f })) {
		return nil, shape
	}
	return json.Marshal(cred)
}

// panelPackBody accepts { "json": "<pack JSON text>" }; Bili validates the pack itself.
func panelPackBody(raw *string) ([]byte, error) {
	shape := errors.New(`expected { "json": "<pack JSON text>" }`)
	if raw == nil {
		return nil, shape
	}
	fields, ok := panelObject([]byte(*raw), []string{"json"}, nil)
	var text string
	if !ok || json.Unmarshal(fields["json"], &text) != nil {
		return nil, shape
	}
	if strictJSON(text) != nil {
		return nil, errors.New("Pack text must be one JSON value without duplicate keys")
	}
	return json.Marshal(map[string]string{"json": text})
}

var errPanelUnsupported = errors.New("unsupported")

// panelConfigBody allows the billing price table and the passthrough flag. Over
// mTLS it also allows the raw config file text and the upstream proxy pair the
// Bili UI sends; those go to Bili byte for byte so its own parser validates
// them and keeps number semantics.
func panelConfigBody(raw *string, mtls bool) ([]byte, error) {
	if raw == nil {
		return nil, errors.New("Config change needs a JSON body")
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(*raw), &fields) != nil || fields == nil {
		return nil, errors.New("Config change must be a JSON object")
	}
	_, hasMode := fields["upstreamProxyMode"]
	_, hasProxy := fields["upstreamProxy"]
	_, hasFile := fields["file"]
	if (len(fields) == 2 && hasMode && hasProxy) || (len(fields) == 1 && hasFile) {
		if !mtls {
			return nil, errPanelNeedsMTLS
		}
		if hasFile {
			var text string
			var root map[string]json.RawMessage
			// The editor sends JSONC like Bili's parseBiliConfig accepts: comments and trailing
			// commas. Check a stripped copy here; Bili still parses the original text.
			plain := func(src string) (string, bool) {
				out := []byte(src)
				last := byte(0)
				for i := 0; i < len(out); i++ {
					switch c := out[i]; {
					case c == '"':
						for i++; i < len(out) && out[i] != '"'; i++ {
							if out[i] == '\\' {
								i++
							}
						}
						if i >= len(out) {
							return "", false
						}
						last = '"'
					case c == '/' && i+1 < len(out) && out[i+1] == '/':
						for ; i < len(out) && out[i] != '\n'; i++ {
							out[i] = ' '
						}
					case c == '/' && i+1 < len(out) && out[i+1] == '*':
						end := strings.Index(string(out[i+2:]), "*/")
						if end < 0 {
							return "", false
						}
						for j := i; j < i+end+4; j++ {
							if out[j] != '\n' {
								out[j] = ' '
							}
						}
						i += end + 3
					case c == ']' || c == '}':
						if last == ',' {
							for j := i - 1; j >= 0; j-- {
								if out[j] == ',' {
									out[j] = ' '
									break
								}
							}
						}
						last = c
					case c == ',' && (last == '{' || last == '[' || last == ','):
						return "", false
					case c != ' ' && c != '\t' && c != '\n' && c != '\r':
						last = c
					}
				}
				return string(out), true
			}
			stripped, ok := "", json.Unmarshal(fields["file"], &text) == nil
			if ok {
				stripped, ok = plain(text)
			}
			if !ok || strictJSON(stripped) != nil || json.Unmarshal([]byte(stripped), &root) != nil || root == nil {
				return nil, errors.New("file must be the config as JSON or JSONC object text without duplicate keys")
			}
			return []byte(*raw), nil
		}
		var mode string
		var proxy *string
		if json.Unmarshal(fields["upstreamProxyMode"], &mode) != nil || (mode != "auto" && mode != "manual" && mode != "direct") {
			return nil, errors.New("upstreamProxyMode must be auto, manual or direct")
		}
		if json.Unmarshal(fields["upstreamProxy"], &proxy) != nil || (proxy != nil && (len(*proxy) > 2048 || strings.ContainsFunc(*proxy, func(r rune) bool { return r < 0x20 || r == 0x7f }))) {
			return nil, errors.New("upstreamProxy must be a single-line URL string or null")
		}
		return []byte(*raw), nil
	}
	if len(fields) != 1 {
		return nil, errPanelUnsupported
	}
	if v, ok := fields["passthrough"]; ok {
		var flag *bool
		if json.Unmarshal(v, &flag) != nil {
			return nil, errors.New("passthrough must be true, false or null")
		}
		return json.Marshal(map[string]*bool{"passthrough": flag})
	}
	v, ok := fields["billing"]
	if !ok {
		return nil, errPanelUnsupported
	}
	type price struct {
		Input      float64  `json:"input"`
		Output     *float64 `json:"output,omitempty"`
		CacheRead  *float64 `json:"cacheRead,omitempty"`
		CacheWrite *float64 `json:"cacheWrite,omitempty"`
	}
	var billing *struct {
		Prices map[string]price `json:"prices"`
	}
	if string(v) != "null" {
		shape := errors.New(`billing must be null or { "prices": { "<model>": { "input", "output", "cacheRead", "cacheWrite" } } }`)
		root, ok := panelObject(v, []string{"prices"}, nil)
		var entries map[string]json.RawMessage
		if !ok || json.Unmarshal(root["prices"], &entries) != nil || entries == nil || len(entries) > 1000 {
			return nil, shape
		}
		billing = &struct {
			Prices map[string]price `json:"prices"`
		}{Prices: map[string]price{}}
		for model, entry := range entries {
			e, ok := panelObject(entry, []string{"input"}, []string{"output", "cacheRead", "cacheWrite"})
			if model == "" || len(model) > 256 || !ok {
				return nil, shape
			}
			// Match Bili's parseBillingSettings: input must be > 0, optional prices >= 0, and null is invalid.
			var p price
			var bad bool
			num := func(raw json.RawMessage, min float64, strict bool) *float64 {
				var n float64
				if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) || json.Unmarshal(raw, &n) != nil || n < min || (strict && n == min) || n > 1e6 {
					bad = true
				}
				return &n
			}
			p.Input = *num(e["input"], 0, true)
			for key, dst := range map[string]**float64{"output": &p.Output, "cacheRead": &p.CacheRead, "cacheWrite": &p.CacheWrite} {
				if raw, present := e[key]; present {
					*dst = num(raw, 0, false)
				}
			}
			if bad {
				return nil, errors.New("billing input must be above 0 and other prices at least 0, all numbers up to 1000000 $/Mtok")
			}
			billing.Prices[model] = p
		}
	}
	return json.Marshal(map[string]any{"billing": billing})
}

func panelSingleField(raw *string, name string, valid *regexp.Regexp) ([]byte, error) {
	var fields map[string]json.RawMessage
	var value string
	if raw == nil || json.Unmarshal([]byte(*raw), &fields) != nil || len(fields) != 1 || json.Unmarshal(fields[name], &value) != nil || !valid.MatchString(value) {
		return nil, errors.New(`expected { "` + name + `": "<valid id>" }`)
	}
	return json.Marshal(map[string]string{name: value})
}

// panelObject parses one JSON object whose keys match the schema exactly.
func panelObject(raw []byte, required, optional []string) (map[string]json.RawMessage, bool) {
	var fields map[string]json.RawMessage
	if strictJSON(string(raw)) != nil || json.Unmarshal(raw, &fields) != nil || fields == nil {
		return nil, false
	}
	allowed := map[string]bool{}
	for _, k := range required {
		if _, ok := fields[k]; !ok {
			return nil, false
		}
		allowed[k] = true
	}
	for _, k := range optional {
		allowed[k] = true
	}
	for k := range fields {
		if !allowed[k] {
			return nil, false
		}
	}
	return fields, true
}

// strictJSON rejects trailing data and duplicate object keys, which JSON
// parsers resolve differently.
func strictJSON(s string) error {
	dec := json.NewDecoder(strings.NewReader(s))
	if err := strictJSONValue(dec); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("trailing data")
	}
	return nil
}

func strictJSONValue(dec *json.Decoder) error {
	t, err := dec.Token()
	if err != nil {
		return err
	}
	switch t {
	case json.Delim('['):
		for dec.More() {
			if err := strictJSONValue(dec); err != nil {
				return err
			}
		}
	case json.Delim('{'):
		seen := map[string]bool{}
		for dec.More() {
			k, err := dec.Token()
			if err != nil {
				return err
			}
			if key, _ := k.(string); seen[key] {
				return errors.New("duplicate key")
			} else {
				seen[key] = true
			}
			if err := strictJSONValue(dec); err != nil {
				return err
			}
		}
	default:
		return nil
	}
	_, err = dec.Token()
	return err
}
