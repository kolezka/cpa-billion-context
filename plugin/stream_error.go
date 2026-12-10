package main

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
)

// The plugin ABI hands a failed stream read over as text only, so the HTTP status is gone.
// A read fails after headers, where the host's own errors are 5xx (502 for a cut Claude stream);
// plain text is therefore framed with the host's 5xx classes. JSON keeps its own fields.
const (
	serverErrorType = "server_error"
	serverErrorCode = "internal_server_error"
)

var (
	responsesSecretValue = regexp.MustCompile(`(?i)((?:"?(?:api[_-]?key|access[_-]?token|token|authorization|secret)"?)\s*[=:]\s*"?)([^\s"&,;}]+)`)
	responsesBearer      = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+`)
)

// streamErrorText returns the trimmed host error, or false when it must not reach the client.
func streamErrorText(raw, auth string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > errorBodyLimit {
		return "", false
	}
	if token := strings.TrimPrefix(auth, "Bearer "); token != "" && strings.Contains(raw, token) {
		return "", false
	}
	if strings.HasPrefix(raw, "{") {
		safe := publicProviderError([]byte(raw), auth)
		return safe, safe != ""
	}
	return raw, strings.IndexFunc(raw, unicode.IsControl) < 0
}

// claudeStreamError mirrors the host's Messages terminal error frame for a stream that failed
// after headers. JSON provider errors keep their type and message; short plain text becomes
// api_error, as the host does for its own "upstream stream closed before message_stop".
func claudeStreamError(raw, auth string) []byte {
	text, ok := streamErrorText(raw, auth)
	if !ok {
		return nil
	}
	errType, message := "api_error", text
	if strings.HasPrefix(text, "{") {
		var payload struct {
			Error struct {
				Type    string `json:"type"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal([]byte(text), &payload) != nil {
			return nil
		}
		message = payload.Error.Message
		if payload.Error.Type != "" {
			errType = payload.Error.Type
		}
	}
	frame, _ := json.Marshal(map[string]any{"type": "error", "error": map[string]string{"type": errType, "message": message}})
	return frame
}

// chatStreamError mirrors the host's Chat Completions `data:` error body (BuildErrorResponseBody).
func chatStreamError(raw, auth string) []byte {
	text, ok := streamErrorText(raw, auth)
	if !ok {
		return nil
	}
	if strings.HasPrefix(text, "{") {
		var compact bytes.Buffer
		if json.Compact(&compact, []byte(text)) != nil {
			return nil
		}
		return compact.Bytes()
	}
	frame, _ := json.Marshal(map[string]any{"error": map[string]string{"message": text, "type": serverErrorType, "code": serverErrorCode}})
	return frame
}

// responsesStreamError mirrors the host's Responses `event: error` chunk (BuildOpenAIResponsesStreamErrorChunk)
// for plain text; seq is the number of JSON data frames already sent, as the host's framer counts them.
func responsesStreamError(raw, auth string, seq int) []byte {
	text, ok := streamErrorText(raw, auth)
	if !ok || strings.HasPrefix(text, "{") {
		return nil
	}
	// Same redaction and 2048-rune cap as the host's responsesStreamErrorText.
	text = responsesSecretValue.ReplaceAllString(text, `${1}[REDACTED]`)
	text = responsesBearer.ReplaceAllString(text, "Bearer [REDACTED]")
	if runes := []rune(text); len(runes) > 2048 {
		text = string(runes[:2048]) + "…"
	}
	frame, _ := json.Marshal(map[string]any{"type": "error", "error": map[string]any{"type": serverErrorType, "code": serverErrorCode, "message": text, "param": nil}, "sequence_number": seq})
	return frame
}
