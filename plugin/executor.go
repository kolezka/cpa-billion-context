package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
)

func isEventStream(contentType string) bool {
	mediaType, _, err := mime.ParseMediaType(contentType)
	return err == nil && mediaType == "text/event-stream"
}

func handleMethod(method string, raw []byte) ([]byte, error) {
	return handleMethodWithHost(method, raw, callHost)
}

func handleMethodWithHost(method string, raw []byte, callHost hostCall) ([]byte, error) {
	switch method {
	case "plugin.register", "plugin.reconfigure":
		next, err := parseSettings(raw)
		if err != nil {
			return nil, err
		}
		if _, err := sidecarRoutesFor(next); err != nil {
			return nil, err
		}
		if _, err := callbackAddr(); err != nil {
			return nil, err
		}
		currentSettings.Store(next)
		admission.resume()
		// Open a pinned port now so a restart can be checked before any turn. A busy port (an old image
		// during hot reload) is retried by the first turn.
		if os.Getenv("BILI_CALLBACK_ADDR") != "" {
			_, _ = hub.start()
		}
		formats := []string{"chat-completions"}
		if os.Getenv("BILI_EXPERIMENTAL_GEMINI_JSON") == "1" {
			formats = append(formats, "gemini")
		}
		if os.Getenv("BILI_EXPERIMENTAL_MESSAGES_JSON") == "1" {
			formats = append(formats, "anthropic")
		}
		if os.Getenv("BILI_EXPERIMENTAL_RESPONSES") == "1" {
			formats = append(formats, "responses")
		}
		return okEnvelope(map[string]any{"schema_version": 10, "metadata": map[string]any{"Name": identifier, "Version": "0.1.1", "Author": "kolezka", "GitHubRepository": "https://github.com/kolezka/cpa-billion-context", "ConfigFields": []any{routingModeField, sidecarsField, sharedSidecarField}}, "capabilities": map[string]any{"management_api": os.Getenv("BILI_SIDECAR_URL") != "", "executor": true, "model_provider": true, "model_router": true, "executor_model_scope": "static", "executor_input_formats": formats, "executor_output_formats": formats, "response_interceptor": true, "response_stream_interceptor": true}})
	case "response.intercept_after", "response.intercept_stream_chunk":
		return interceptSessionHeader(method, raw)
	case "management.register":
		return okEnvelope(map[string]any{"resources": []map[string]string{{"Path": "/ui", "Menu": "Bili", "Description": "Billion Context Web UI"}}, "routes": []map[string]string{{"Method": "GET", "Path": panelRoute}, {"Method": "POST", "Path": panelRoute}}})
	case "management.handle":
		origin := os.Getenv("BILI_SIDECAR_URL")
		if _, err := sidecarRoutes(); origin == "" || err != nil {
			return nil, errors.New("Bili Web UI requires a single local sidecar")
		}
		return servePanel(raw, origin)
	case "executor.count_tokens":
		return json.Marshal(envelope{Error: &envelopeError{Code: "not_implemented", HTTPStatus: http.StatusNotImplemented, Message: "Bili token counting is not implemented"}})
	case "executor.identifier":
		return okEnvelope(map[string]string{"identifier": identifier})
	case "model.static":
		models, err := modelCatalog(callHost)
		if err != nil {
			return nil, err
		}
		return okEnvelope(map[string]any{"Provider": identifier, "Models": models})
	case "model.route":
		return routeModel(raw)
	case "plugin.quiesce":
		if err := admission.quiesce(); err != nil {
			return nil, err
		}
		// Hot reload retires this image without calling shutdown; free a pinned port for the replacement.
		hub.shutdown()
		return okEnvelope(struct{}{})
	case "model.for_auth", "plugin.shutdown":
		return okEnvelope(struct{}{})
	case "executor.execute", "executor.execute_stream":
		var req execRequest
		if err := json.Unmarshal(raw, &req); err != nil {
			return nil, err
		}
		scope, _ := req.Metadata["caller_scope"].(string)
		c, assigned, err := sidecarFor(scope)
		if err != nil {
			return nil, err
		}
		if !assigned {
			return nil, &envelopeError{Code: "request_scoped", Message: `{"error":{"message":"caller is not assigned to this Bili sidecar","type":"permission_error","code":"sidecar_not_assigned"}}`, HTTPStatus: http.StatusForbidden}
		}
		if req.Stream != (method == "executor.execute_stream") {
			return nil, errors.New("wrong executor stream mode")
		}
		if req.Stream {
			if req.StreamID == "" {
				return nil, errors.New("missing executor stream id")
			}
			if err := admission.begin(); err != nil {
				return nil, err
			}
			opened := make(chan http.Header, 1)
			go func() {
				defer admission.end()
				err := runSignaledTurn(c, req, callHost, func(r *http.Response) error {
					if !isEventStream(r.Header.Get("Content-Type")) {
						return errors.New("Bili did not return SSE")
					}
					headers := http.Header{"Content-Type": {"text/event-stream"}}
					if session := r.Header.Get(sessionHeader); session != "" {
						headers.Set(privateSessionHeader, session)
					}
					opened <- headers
					buf := make([]byte, 32<<10)
					for {
						n, e := r.Body.Read(buf)
						if n > 0 {
							if _, err := callHost("host.stream.emit", map[string]any{"stream_id": req.StreamID, "payload": buf[:n]}); err != nil {
								return err
							}
						}
						if e == io.EOF {
							return nil
						}
						if e != nil {
							return e
						}
					}
				})
				close(opened)
				closeReq := map[string]any{"stream_id": req.StreamID}
				if err != nil {
					closeReq["error"] = err.Error()
					if detail, ok := err.(*envelopeError); ok {
						closeReq["error_detail"] = detail
					}
				}
				callHost("host.stream.close", closeReq)
			}()
			headers := <-opened
			if headers == nil {
				headers = http.Header{"Content-Type": {"text/event-stream"}}
			}
			return okEnvelope(map[string]any{"headers": headers})
		}
		if err := admission.begin(); err != nil {
			return nil, err
		}
		defer admission.end()
		var body []byte
		headers := http.Header{"Content-Type": {"application/json"}}
		err = runSignaledTurn(c, req, callHost, func(r *http.Response) error {
			var e error
			body, e = io.ReadAll(io.LimitReader(r.Body, bodyLimit+1))
			if len(body) > bodyLimit || !bytes.HasPrefix(bytes.TrimSpace(body), []byte("{")) || !json.Valid(body) {
				return errors.New("invalid Bili JSON response")
			}
			if session := r.Header.Get(sessionHeader); session != "" {
				headers.Set(privateSessionHeader, session)
			}
			return e
		})
		if err != nil {
			return nil, err
		}
		return okEnvelope(map[string]any{"Payload": body, "Headers": headers})
	default:
		return errorEnvelope("unsupported_method", "unsupported executor method"), nil
	}
}
