package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
)

// The executor reports Bili's session under a private name. The host forwards only
// headers that interceptors change unless passthrough-headers is on, so the plugin's own
// interceptor renames it; a plain copy would produce an empty diff and be dropped.
const (
	sessionHeader        = "X-Bili-Session"
	privateSessionHeader = "X-Cpa-Bili-Session"
)

type interceptRequest struct {
	Kind            string
	SourceFormat    string
	ResponseHeaders http.Header
	Body            []byte
	ChunkIndex      *int
}

type interceptResponse struct {
	Body         []byte      `json:",omitempty"`
	Headers      http.Header `json:",omitempty"`
	ClearHeaders []string    `json:",omitempty"`
}

func interceptSessionHeader(method string, raw []byte) ([]byte, error) {
	var req interceptRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, err
	}
	if method == "response.intercept_stream_chunk" && (req.ChunkIndex == nil || *req.ChunkIndex != -1) {
		if req.ChunkIndex != nil && *req.ChunkIndex >= 0 && req.SourceFormat == "openai" && http.Header(req.ResponseHeaders).Get(sessionHeader) != "" && biliChatError(req.Body) {
			// The host's Chat handler ends the stream at the first error chunk, dropping the
			// [DONE] Bili sends right after it. It writes `data: <chunk>\n\n`, so the marker
			// appended here reaches the client as Bili's own bytes.
			return okEnvelope(interceptResponse{Body: append(bytes.Clone(req.Body), "\n\ndata: [DONE]"...)})
		}
		return okEnvelope(interceptResponse{})
	}
	if method == "response.intercept_after" && req.Kind == "model_list" {
		body, err := mirrorCatalog(req.Body, req.SourceFormat)
		if err != nil {
			return nil, err
		}
		return okEnvelope(interceptResponse{Body: body})
	}
	if method == "response.intercept_after" && req.Kind != "execution" {
		return okEnvelope(interceptResponse{})
	}
	// Only this executor sets the private header, so it alone marks a Bili response.
	session := strings.TrimSpace(http.Header(req.ResponseHeaders).Get(privateSessionHeader))
	if session == "" {
		return okEnvelope(interceptResponse{})
	}
	return okEnvelope(interceptResponse{Headers: http.Header{sessionHeader: {session}}, ClearHeaders: []string{privateSessionHeader}})
}

// biliChatError matches the stream error chunk Bili's Chat adapter writes (always followed by [DONE]).
func biliChatError(body []byte) bool {
	var chunk struct {
		Choices json.RawMessage `json:"choices"`
		Error   struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	return json.Unmarshal(body, &chunk) == nil && chunk.Choices == nil && chunk.Error.Code == "upstream_error" && strings.HasPrefix(chunk.Error.Message, "[acp-proxy: ")
}
