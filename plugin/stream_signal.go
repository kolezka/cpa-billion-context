package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"sync/atomic"
	"time"
)

func runSignaledTurn(c config, req execRequest, call hostCall, consume func(*http.Response) error) error {
	parent, expire := context.WithTimeout(context.Background(), 5*time.Minute)
	defer expire()
	ctx, stop, err := streamSignal(parent, req.CallbackID, call)
	if err != nil {
		return err
	}
	defer stop()
	return runTurn(ctx, c, req, call, consume)
}

// The host owns the lifetime of this empty GET. Conversation bytes and the
// sidecar callback bearer never enter the host HTTP redirect/proxy machinery.
func streamSignal(parent context.Context, callbackID string, call hostCall) (context.Context, func(), error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, nil, err
	}
	var nonce [32]byte
	rand.Read(nonce[:])
	path := "/wait/" + hex.EncodeToString(nonce[:])
	ctx, cancel := context.WithCancel(parent)
	ready := make(chan struct{})
	finished := make(chan struct{})
	var claimed atomic.Bool
	server := http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.RequestURI != path || r.Method != http.MethodGet || !claimed.CompareAndSwap(false, true) {
			http.NotFound(w, r)
			return
		}
		close(ready)
		select {
		case <-r.Context().Done():
			cancel()
		case <-ctx.Done():
		}
		w.WriteHeader(http.StatusNoContent)
	})}
	go server.Serve(listener)
	go func() {
		defer close(finished)
		_, _ = call("host.http.do", map[string]any{"method": "GET", "url": "http://" + listener.Addr().String() + path, "host_callback_id": callbackID})
	}()
	stop := func() {
		cancel()
		// The host can reject before Serve registers the listener with the server.
		listener.Close()
		server.Close()
	}
	select {
	case <-ready:
		return ctx, stop, nil
	case <-finished:
		stop()
		return nil, nil, errors.New("host cancellation signal did not connect")
	case <-parent.Done():
		stop()
		return nil, nil, parent.Err()
	}
}
