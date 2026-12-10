package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const identifier = "bili-executor"
const chatPath = "/v1/chat/completions"
const bodyLimit = 64 << 20

// Model is the underlying host model of the current bc/ turn, set by runTurn.
type config struct{ Sidecar, Model string }

func (c config) validate() error {
	u, e := url.Parse(c.Sidecar)
	if e != nil || u.Scheme != "http" || net.ParseIP(u.Hostname()) == nil || !net.ParseIP(u.Hostname()).IsLoopback() || u.Port() == "" || u.User != nil || strings.ContainsAny(c.Sidecar, "?#") || u.Path != "" {
		return errors.New("BILI_SIDECAR_URL must be an HTTP literal loopback origin with port and no path")
	}
	return nil
}

type execRequest struct {
	Metadata                 map[string]any
	Headers                  http.Header
	Model, SourceFormat, Alt string
	Stream                   bool
	Payload, OriginalRequest []byte
	CallbackID               string `json:"host_callback_id"`
	StreamID                 string `json:"stream_id"`
}
type nestedRequest struct {
	Model          string      `json:"model"`
	CallerScope    string      `json:"caller_scope,omitempty"`
	ForcedProvider string      `json:"forced_provider"`
	Alt            string      `json:"alt,omitempty"`
	Body           []byte      `json:"body"`
	Stream         bool        `json:"stream"`
	Entry          string      `json:"entry_protocol"`
	Exit           string      `json:"exit_protocol"`
	CallbackID     string      `json:"host_callback_id"`
	Headers        http.Header `json:"headers"`
}
type hostCall func(string, any) (json.RawMessage, error)

func callInto(call hostCall, method string, req, dest any) error {
	raw, err := call(method, req)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, dest)
}

// conversationHeaders mirrors the conversation identity headers of Bili 0.1.218 conversationHeaderSource.
var conversationHeaders = []string{"X-Claude-Code-Session-Id", "X-Grok-Session-Id", "X-Grok-Conv-Id", "X-Mavis-Session-Id", "Agent-Session-Id", "X-Opencode-Session-Id", "X-Session-Affinity", "X-Acp-Session", "X-Conversation-Id", "X-Agent-Task-Id", "X-Session-Id", "X-Opencode-Session", "Session-Id"}

type wireProtocol struct{ format, path, prefix string }

func turnProtocol(req execRequest) (wireProtocol, error) {
	var envelope struct {
		Model              string
		Contents           []json.RawMessage
		Messages           []json.RawMessage
		Input              json.RawMessage
		PreviousResponseID json.RawMessage `json:"previous_response_id"`
		Stream             json.RawMessage
		MaxTokens          json.RawMessage `json:"max_tokens"`
	}
	if json.Unmarshal(req.OriginalRequest, &envelope) != nil {
		return wireProtocol{}, errors.New("invalid original JSON request")
	}
	stream := false
	switch string(envelope.Stream) {
	case "", "false":
	case "null":
		// Both public OpenAI protocols accept null as non-streaming in standalone Bili.
		if !isChat(req.SourceFormat) && req.SourceFormat != "openai-response" {
			return wireProtocol{}, errors.New("original stream field must be boolean")
		}
	case "true":
		stream = true
	default:
		return wireProtocol{}, errors.New("original stream field must be boolean")
	}
	// Gemini names the model in the URL; Bili must see the underlying model there, as standalone does.
	if req.SourceFormat == "gemini" && !stream && len(envelope.Contents) > 0 && envelope.Model == "" {
		model := url.PathEscape(strings.TrimPrefix(req.Model, modelPrefix))
		if req.Stream {
			return wireProtocol{"gemini", "/v1beta/models/" + model + ":streamGenerateContent?alt=sse", "/bili/google/"}, nil
		}
		return wireProtocol{"gemini", "/v1beta/models/" + model + ":generateContent", "/bili/google/"}, nil
	}
	if req.Model != "" && envelope.Model == req.Model && stream == req.Stream {
		if isChat(req.SourceFormat) && envelope.Messages != nil {
			return wireProtocol{"openai", chatPath, "/bili/"}, nil
		}
		if req.SourceFormat == "claude" && envelope.Messages != nil {
			var limit int
			if json.Unmarshal(envelope.MaxTokens, &limit) == nil && limit > 0 {
				return wireProtocol{"claude", "/v1/messages", "/bili/anthropic/"}, nil
			}
		}
		var previousID string
		byPreviousID := (req.Alt == "responses/compact" || req.Alt == "") && len(envelope.Input) == 0 && json.Unmarshal(envelope.PreviousResponseID, &previousID) == nil && strings.TrimSpace(previousID) != ""
		hasInput := len(envelope.Input) > 0 && (envelope.Input[0] == '[' || envelope.Input[0] == '"')
		if req.SourceFormat == "openai-response" && (hasInput || byPreviousID) {
			if req.Alt == "responses/compact" {
				if stream {
					return wireProtocol{}, errors.New("compact does not support streaming")
				}
				return wireProtocol{"openai-response", "/v1/responses/compact", "/bili/responses/"}, nil
			}
			return wireProtocol{"openai-response", "/v1/responses", "/bili/responses/"}, nil
		}
	}
	return wireProtocol{}, errors.New("original request does not match negotiated protocol")
}
func runTurn(ctx context.Context, c config, req execRequest, call hostCall, consume func(*http.Response) error) error {
	if err := c.validate(); err != nil {
		return err
	}
	model, allowed := turnModel(req.Model)
	if !allowed || req.CallbackID == "" || !formatEnabled(req.SourceFormat, req.Stream) {
		return errors.New("expected a scoped request for a Bili model in an enabled format")
	}
	c.Model = model
	// Bili picks the model row and window from the body; it must see the underlying model.
	original, err := withTopLevelModel(req.OriginalRequest, c.Model)
	if err != nil {
		return err
	}
	protocol, err := turnProtocol(req)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	origin, err := hub.start()
	if err != nil {
		// A busy or unusable local callback port is not a fault of the shared plugin credential.
		return &envelopeError{Code: "request_scoped", Message: "Bili callback listener unavailable", HTTPStatus: http.StatusServiceUnavailable}
	}
	callerScope, _ := req.Metadata["caller_scope"].(string)
	nonce, unregister, err := hub.register(ctx, func(nonce string) http.Handler {
		return bridge(c, protocol, req.CallbackID, callerScope, "Bearer "+nonce, call)
	})
	if err != nil {
		return err
	}
	defer unregister()
	dst := c.Sidecar + protocol.prefix + origin + protocol.path
	outbound, err := http.NewRequestWithContext(ctx, http.MethodPost, dst, bytes.NewReader(original))
	if err != nil {
		return err
	}
	// Forward client identity to the assigned sidecar, never to the provider.
	// Bili's conversationHeaderSource reads one list for every format; Session_id is set raw because Go would canonicalize it.
	for _, name := range conversationHeaders {
		if value := req.Headers.Get(name); value != "" {
			outbound.Header.Set(name, value)
		}
	}
	if values := req.Headers.Values("Session_id"); len(values) > 0 {
		outbound.Header["Session_id"] = append([]string(nil), values...)
	}
	for _, name := range []string{"X-Bili-Plugin", "X-Bili-Plugin-Conversation", "X-Bili-Plugin-Context-Window", "X-Bili-Plugin-Model", "X-Bili-Plugin-Max-Output", "X-Bili-Plugin-Agent", "X-Bili-Plugin-Purpose", "X-Bili-Plugin-Compression", "X-Bili-Msg-Ids", "X-Bili-Plugin-Instructions-Mutable"} {
		if value := req.Headers.Get(name); value != "" {
			outbound.Header.Set(name, value)
		}
	}
	// Standalone Bili receives and fingerprints the client's own CLIProxyAPI credential; pass the same
	// headers so its key accounting is identical. The callback hub replaces them before the host sees the turn.
	for _, name := range clientCredentialHeaders {
		if value := req.Headers.Get(name); value != "" {
			outbound.Header.Set(name, value)
		}
	}
	outbound.Header.Set(turnHeader, nonce)
	outbound.Header.Set("Content-Type", "application/json")
	transport := &http.Transport{DisableKeepAlives: true}
	client := http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(outbound)
	if err != nil {
		// Transport failures to this caller's local sidecar (refused, reset, client gone) do not indict the shared plugin credential.
		return &envelopeError{Code: "request_scoped", Message: "Bili sidecar request failed", HTTPStatus: http.StatusServiceUnavailable}
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		message := fmt.Sprintf("Bili sidecar returned HTTP %d", res.StatusCode)
		if res.StatusCode >= 400 && res.StatusCode <= 599 {
			detail := &envelopeError{Code: "sidecar_error", Message: message, HTTPStatus: res.StatusCode}
			if raw, err := io.ReadAll(io.LimitReader(res.Body, errorBodyLimit+1)); err == nil {
				if text := publicProviderError(raw, "Bearer "+nonce); text != "" {
					detail.Message = text
				}
			}
			detail.RetryAfterSeconds = retryDelay(res.Header.Get("Retry-After"), time.Now())
			return detail
		}
		return errors.New(message)
	}
	return consume(res)
}

const errorBodyLimit = 16 << 10

// Forward the client-facing validation fields, not arbitrary host diagnostics or headers.
func publicProviderError(raw []byte, auth string) string {
	if len(raw) > errorBodyLimit {
		return ""
	}
	var payload struct {
		Error struct {
			Message string `json:"message"`
			Type    string `json:"type,omitempty"`
			Code    string `json:"code,omitempty"`
			Param   string `json:"param,omitempty"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &payload) != nil || payload.Error.Message == "" {
		return ""
	}
	safe, _ := json.Marshal(payload)
	if token := strings.TrimPrefix(auth, "Bearer "); token != "" && bytes.Contains(safe, []byte(token)) {
		return ""
	}
	return string(safe)
}
func retryDelay(value string, now time.Time) int {
	if seconds, err := strconv.ParseUint(value, 10, 31); err == nil {
		return int(seconds)
	}
	deadline, err := http.ParseTime(value)
	if err != nil || !deadline.After(now) {
		return 0
	}
	// HTTP dates have second precision; rounding down can retry before the deadline.
	seconds := deadline.Unix() - now.Unix()
	if seconds > 1<<31-1 {
		return 0
	}
	return int(seconds)
}

// SSE fields end at a literal CR or LF; escaped newlines inside JSON strings remain intact.
func sseJSON(data []byte) []byte {
	if !bytes.ContainsAny(data, "\r\n") {
		return data
	}
	var compact bytes.Buffer
	if json.Compact(&compact, data) != nil {
		panic(http.ErrAbortHandler)
	}
	return compact.Bytes()
}
func isChat(format string) bool { return format == "openai" || format == "chat-completions" }
func bridge(c config, protocol wireProtocol, scope, callerScope, auth string, call hostCall) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.RequestURI != protocol.path || r.Method != "POST" {
			http.NotFound(w, r)
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte(auth)) != 1 {
			http.Error(w, "unauthorized", 401)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, bodyLimit)
		raw, err := io.ReadAll(r.Body)
		var obj map[string]json.RawMessage
		if err != nil || json.Unmarshal(raw, &obj) != nil || obj == nil {
			http.Error(w, "invalid callback body", 400)
			return
		}
		var stream bool
		if mode, present := obj["stream"]; present {
			switch string(mode) {
			case "true":
				stream = true
			case "false":
			case "null":
				if protocol.format != "openai" && protocol.format != "openai-response" {
					http.Error(w, "invalid stream mode", 400)
					return
				}
			default:
				http.Error(w, "invalid stream mode", 400)
				return
			}
		}
		if protocol.format == "gemini" {
			stream = strings.HasSuffix(protocol.path, ":streamGenerateContent?alt=sse")
		}
		obj["model"], _ = json.Marshal(c.Model)
		body, _ := json.Marshal(obj)
		if protocol.path == "/v1/responses/compact" && stream {
			http.Error(w, "compact does not support streaming", http.StatusBadRequest)
			return
		}
		req := nestedRequest{Model: c.Model, CallerScope: callerScope, Body: body, Stream: stream, Entry: protocol.format, Exit: protocol.format, CallbackID: scope, Headers: http.Header{"Content-Type": {"application/json"}}}
		if protocol.path == "/v1/responses/compact" {
			req.Alt = "responses/compact"
		}
		var res struct {
			Status int `json:"status_code"`
			Body   []byte
			ID     string `json:"stream_id"`
		}
		method := "host.model.execute"
		if stream {
			method += "_stream"
		}
		err = callInto(call, method, req, &res)
		if err != nil && stream && protocol.format == "openai-response" && r.Context().Err() == nil {
			var detail *envelopeError
			var limit struct{ Error struct{ Code string } }
			if errors.As(err, &detail) && detail.HTTPStatus == 400 && json.Unmarshal([]byte(detail.Message), &limit) == nil && limit.Error.Code == "websocket_connection_limit_reached" {
				err = callInto(call, method, req, &res)
			}
		}
		if err != nil {
			status := http.StatusBadGateway
			var detail *envelopeError
			if errors.As(err, &detail) && detail.HTTPStatus >= 400 && detail.HTTPStatus <= 599 {
				status = detail.HTTPStatus
				if detail.RetryAfterSeconds > 0 {
					w.Header().Set("Retry-After", strconv.Itoa(detail.RetryAfterSeconds))
				}
				if text := publicProviderError([]byte(detail.Message), auth); text != "" {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(status)
					io.WriteString(w, text)
					return
				}
			}
			http.Error(w, "host model execution failed", status)
			return
		}
		if res.Status < 200 || res.Status > 599 {
			http.Error(w, "invalid host model status", 502)
			return
		}
		if !stream {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(res.Status)
			w.Write(res.Body)
			return
		}
		if res.ID == "" {
			http.Error(w, "missing host stream", 502)
			return
		}
		id := map[string]string{"stream_id": res.ID}
		closeStream := func() { call("host.model.stream_close", id) }
		stop := context.AfterFunc(r.Context(), closeStream)
		defer func() {
			if stop() {
				closeStream()
			}
		}()
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(res.Status)
		finished := make(map[int]bool)
		typedEvents := protocol.format == "openai-response" || protocol.format == "claude"
		terminal := false
		var pendingEvent string
		firstPayload := true
		var responseID string
		dataFrames := 0
		for {
			var part struct {
				Payload []byte
				Error   string
				Done    bool
			}
			if err := callInto(call, "host.model.stream_read", id, &part); err != nil {
				panic(http.ErrAbortHandler)
			}
			if part.Error != "" {
				if protocol.format == "openai-response" && part.Done && !terminal && len(part.Payload) == 0 && responseID != "" && len(part.Error) <= errorBodyLimit {
					var meta struct {
						Sequence *int `json:"sequence_number"`
					}
					safe := publicProviderError([]byte(part.Error), auth)
					if safe != "" && json.Unmarshal([]byte(part.Error), &meta) == nil && meta.Sequence != nil && *meta.Sequence >= 0 {
						var fields struct {
							Error json.RawMessage `json:"error"`
						}
						if json.Unmarshal([]byte(safe), &fields) == nil {
							frame, _ := json.Marshal(map[string]any{"type": "response.failed", "sequence_number": *meta.Sequence, "response": map[string]any{"id": responseID, "status": "failed", "error": fields.Error}})
							fmt.Fprintf(w, "event: response.failed\ndata: %s\n\n", frame)
							return
						}
					}
				}
				// Standalone Bili reads the host's Messages error frame before the stream ends; send the same.
				if protocol.format == "claude" && !terminal && pendingEvent == "" {
					if frame := claudeStreamError(part.Error, auth); frame != nil {
						fmt.Fprintf(w, "event: error\ndata: %s\n\n", frame)
						return
					}
				}
				// The host ends a cut Chat stream with its error body and no [DONE]; Bili adds its own.
				if protocol.format == "openai" && !terminal {
					if frame := chatStreamError(part.Error, auth); frame != nil {
						fmt.Fprintf(w, "data: %s\n\n", frame)
						return
					}
				}
				// The host's Gemini SSE handler (alt=sse) ends a cut stream with `event: error` and its error body.
				if protocol.format == "gemini" && !terminal {
					if frame := chatStreamError(part.Error, auth); frame != nil {
						fmt.Fprintf(w, "event: error\ndata: %s\n\n", frame)
						return
					}
				}
				if protocol.format == "openai-response" && !terminal && pendingEvent == "" {
					if frame := responsesStreamError(part.Error, auth, dataFrames); frame != nil {
						fmt.Fprintf(w, "\nevent: error\ndata: %s\n\n", frame)
						return
					}
				}
				panic(http.ErrAbortHandler)
			}
			payloads := [][]byte{part.Payload}
			if typedEvents {
				jsonPayload := bytes.TrimSpace(bytes.TrimPrefix(part.Payload, []byte{0xef, 0xbb, 0xbf}))
				for len(jsonPayload) > 0 && jsonPayload[0] == ':' {
					end := bytes.IndexAny(jsonPayload, "\r\n")
					if end < 0 {
						jsonPayload = nil
						break
					}
					jsonPayload = bytes.TrimSpace(jsonPayload[end:])
				}
				if !json.Valid(jsonPayload) {
					// Preserve raw JSON; host translators can coalesce several SSE events into one read.
					normalized := bytes.ReplaceAll(bytes.ReplaceAll(part.Payload, []byte("\r\n"), []byte("\n")), []byte("\r"), []byte("\n"))
					payloads = bytes.Split(normalized, []byte("\n\n"))
				}
			}
			for index, raw := range payloads {
				if len(raw) == 0 {
					continue
				}
				frameDone := part.Done && index == len(payloads)-1
				if firstPayload && typedEvents {
					raw = bytes.TrimPrefix(raw, []byte("\uFEFF"))
				}
				firstPayload = false
				payload := bytes.TrimSpace(raw)
				if typedEvents {
					for len(payload) > 0 && payload[0] == ':' {
						end := bytes.IndexAny(payload, "\r\n")
						if end < 0 {
							payload = nil
							break
						}
						payload = bytes.TrimLeft(payload[end:], "\r\n")
					}
					if bytes.HasPrefix(payload, []byte("event:")) && !bytes.ContainsAny(payload, "\r\n") {
						if terminal || frameDone || pendingEvent != "" {
							panic(http.ErrAbortHandler)
						}
						pendingEvent = strings.TrimSpace(string(payload[len("event:"):]))
						continue
					}
					if len(payload) == 0 {
						if frameDone && !terminal {
							panic(http.ErrAbortHandler)
						}
						if frameDone {
							return
						}
						continue
					}
					frameType := pendingEvent
					pendingEvent = ""
					if bytes.HasPrefix(payload, []byte("event:")) {
						if frameType != "" {
							panic(http.ErrAbortHandler)
						}
						end := bytes.IndexAny(payload, "\r\n")
						name, rest := payload[:end], payload[end+1:]
						if payload[end] == '\r' {
							rest = bytes.TrimPrefix(rest, []byte("\n"))
						}
						for len(rest) > 0 && rest[0] == ':' {
							i := bytes.IndexAny(rest, "\r\n")
							if i < 0 {
								rest = nil
								break
							}
							cr := rest[i] == '\r'
							rest = rest[i+1:]
							if cr {
								rest = bytes.TrimPrefix(rest, []byte("\n"))
							}
						}
						if len(rest) == 0 && !terminal && !frameDone {
							pendingEvent = strings.TrimSpace(string(name[len("event:"):]))
							continue
						}
						if !bytes.HasPrefix(rest, []byte("data:")) {
							panic(http.ErrAbortHandler)
						}
						frameType = strings.TrimSpace(string(name[len("event:"):]))
						payload = rest
					}
					data := bytes.TrimSpace(bytes.TrimPrefix(payload, []byte("data:")))
					if bytes.HasPrefix(payload, []byte("data:")) && !json.Valid(data) && bytes.ContainsAny(data, "\r\n") {
						lines := bytes.Split(bytes.ReplaceAll(bytes.ReplaceAll(payload, []byte("\r\n"), []byte("\n")), []byte("\r"), []byte("\n")), []byte("\n"))
						fields := lines[:0]
						for _, line := range lines {
							if bytes.HasPrefix(line, []byte(":")) {
								continue
							}
							value, ok := bytes.CutPrefix(line, []byte("data:"))
							if !ok {
								panic(http.ErrAbortHandler)
							}
							fields = append(fields, bytes.TrimPrefix(value, []byte(" ")))
						}
						data = bytes.Join(fields, []byte("\n"))
					}
					var event struct{ Type string }
					if json.Unmarshal(data, &event) != nil || event.Type == "" || (frameType != "" && event.Type != frameType) || strings.ContainsAny(event.Type, "\r\n") || terminal {
						panic(http.ErrAbortHandler)
					}
					switch event.Type {
					case "response.created":
						var created struct{ Response struct{ ID string } }
						if json.Unmarshal(data, &created) == nil {
							responseID = created.Response.ID
						}
					case "response.completed", "response.failed", "response.incomplete":
						terminal = protocol.format == "openai-response"
					case "message_stop":
						terminal = protocol.format == "claude"
					case "error":
						terminal = true
					}
					if _, err = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event.Type, sseJSON(data)); err != nil {
						return
					}
					dataFrames++
					w.(http.Flusher).Flush()
				} else {
					if protocol.format == "gemini" {
						payload = bytes.TrimSpace(bytes.TrimPrefix(payload, []byte("data:")))
					}
					var event struct {
						PromptFeedback struct{ BlockReason string }
						Candidates     []struct {
							Index        int
							FinishReason string
						}
						Choices []struct {
							Index  int    `json:"index"`
							Finish string `json:"finish_reason"`
						}
					}
					if len(payload) == 0 || payload[0] != '{' || json.Unmarshal(payload, &event) != nil {
						panic(http.ErrAbortHandler)
					}
					if protocol.format == "gemini" {
						if terminal {
							panic(http.ErrAbortHandler)
						}
						if len(finished) == 0 && len(event.Candidates) == 0 && event.PromptFeedback.BlockReason != "" && event.PromptFeedback.BlockReason != "BLOCK_REASON_UNSPECIFIED" {
							terminal = true
						}
						event.Choices = nil
						for _, candidate := range event.Candidates {
							if finished[candidate.Index] {
								panic(http.ErrAbortHandler)
							}
							finished[candidate.Index] = candidate.FinishReason != "" && candidate.FinishReason != "FINISH_REASON_UNSPECIFIED"
						}
					}
					for _, choice := range event.Choices {
						if finished[choice.Index] {
							panic(http.ErrAbortHandler)
						}
						finished[choice.Index] = choice.Finish != ""
					}
					if _, err = fmt.Fprintf(w, "data: %s\n\n", sseJSON(payload)); err != nil {
						return
					}
					w.(http.Flusher).Flush()
				}
			}
			if part.Done {
				if typedEvents {
					if !terminal {
						panic(http.ErrAbortHandler)
					}
					return
				}
				for _, complete := range finished {
					if !complete {
						panic(http.ErrAbortHandler)
					}
				}
				if len(finished) == 0 && !terminal {
					panic(http.ErrAbortHandler)
				}
				if protocol.format == "gemini" {
					return
				}
				io.WriteString(w, "data: [DONE]\n\n")
				return
			}
		}
	})
}
