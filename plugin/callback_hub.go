package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"os"
	"sync"
	"time"
)

// turnHeader carries the per-turn capability. The callback origin and credential seen by Bili stay
// constant, so Bili keeps one logical upstream for policy, session files and rotation accounting.
const turnHeader = "X-Cpa-Bili-Turn"

// clientCredentialHeaders are the headers Bili fingerprints; they never reach the host via the callback.
var clientCredentialHeaders = []string{"Authorization", "X-Api-Key", "Api-Key", "X-Goog-Api-Key"}

type callbackTurn struct {
	ctx     context.Context
	handler http.Handler
}

type callbackHub struct {
	mu       sync.Mutex
	srv      *http.Server
	listener net.Listener
	origin   string
	turns    map[string]callbackTurn
}

var hub callbackHub

// BILI_CALLBACK_ADDR pins the logical upstream across host restarts; otherwise it is stable per process.
// A failed listen is not cached, so a port freed later (e.g. by the previous image's shutdown) is retried.
func (h *callbackHub) start() (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.srv != nil {
		return h.origin, nil
	}
	addr, err := callbackAddr()
	if err != nil {
		return "", err
	}
	listener, err := net.Listen("tcp4", addr)
	if err != nil {
		return "", err
	}
	h.turns = map[string]callbackTurn{}
	h.origin = "http://" + listener.Addr().String()
	h.listener = listener
	h.srv = &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: time.Minute}
	go h.srv.Serve(listener)
	return h.origin, nil
}

func callbackAddr() (string, error) {
	addr := os.Getenv("BILI_CALLBACK_ADDR")
	if addr == "" {
		return "127.0.0.1:0", nil
	}
	host, port, err := net.SplitHostPort(addr)
	if ip := net.ParseIP(host); err != nil || ip == nil || !ip.IsLoopback() || ip.To4() == nil || port == "" {
		return "", errors.New("BILI_CALLBACK_ADDR must be a literal IPv4 loopback host:port")
	}
	return addr, nil
}

// shutdown frees the port: the host never unloads the image, so a reloaded build would otherwise find it bound.
func (h *callbackHub) shutdown() {
	h.mu.Lock()
	srv, listener := h.srv, h.listener
	h.srv, h.listener, h.turns = nil, nil, nil
	h.mu.Unlock()
	if srv != nil {
		// Serve may not have registered the listener yet, so close it directly as well.
		listener.Close()
		srv.Close()
	}
}

func (h *callbackHub) register(ctx context.Context, handler func(nonce string) http.Handler) (string, func(), error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", nil, err
	}
	nonce := hex.EncodeToString(raw[:])
	h.mu.Lock()
	if h.turns == nil {
		h.mu.Unlock()
		return "", nil, errors.New("bili callback hub is not running")
	}
	h.turns[nonce] = callbackTurn{ctx, handler(nonce)}
	h.mu.Unlock()
	return nonce, func() {
		h.mu.Lock()
		delete(h.turns, nonce)
		h.mu.Unlock()
	}, nil
}

func (h *callbackHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	nonce := r.Header.Get(turnHeader)
	h.mu.Lock()
	var turn callbackTurn
	found := false
	for key, candidate := range h.turns {
		if subtle.ConstantTimeCompare([]byte(key), []byte(nonce)) == 1 {
			turn, found = candidate, true
		}
	}
	h.mu.Unlock()
	if !found || nonce == "" {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(turn.ctx, cancel)
	defer stop()
	r = r.WithContext(ctx)
	r.Header.Del(turnHeader)
	for _, name := range clientCredentialHeaders {
		r.Header.Del(name)
	}
	r.Header.Set("Authorization", "Bearer "+nonce)
	turn.handler.ServeHTTP(w, r)
}
