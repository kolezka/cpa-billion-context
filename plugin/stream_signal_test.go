package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"runtime"
	"syscall"
	"testing"
	"time"
)

func isRefusedDial(goos string, err error) bool {
	if goos == "windows" {
		// Winsock reports WSAECONNREFUSED, not Go's synthetic Windows ECONNREFUSED.
		return errors.Is(err, syscall.Errno(10061))
	}
	return errors.Is(err, syscall.ECONNREFUSED)
}

func TestWindowsRefusedDial(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{"refused", syscall.Errno(10061), true},
		{"reset", syscall.Errno(10054), false},
		{"timeout", context.DeadlineExceeded, false},
		{"message only", errors.New("connection refused"), false},
		{"connected", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := tc.err
			if err != nil {
				err = &net.OpError{Op: "dial", Net: "tcp", Err: err}
			}
			if got := isRefusedDial("windows", err); got != tc.want {
				t.Fatalf("isRefusedDial(windows, %v) = %t, want %t", err, got, tc.want)
			}
		})
	}
}

func TestStreamSignalRejectedBeforeConnect(t *testing.T) {
	for i := 0; i < 32; i++ {
		assertRejectedSignalClosed(t)
	}
}

func assertRejectedSignalClosed(t *testing.T) {
	t.Helper()
	var addr string
	call := func(_ string, args any) (json.RawMessage, error) {
		u, err := url.Parse(args.(map[string]any)["url"].(string))
		if err != nil {
			t.Error(err)
			return nil, err
		}
		addr = u.Host
		return nil, errors.New("synthetic callback rejection")
	}
	parent, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	ctx, stop, err := streamSignal(parent, "scope", call)
	if stop != nil {
		defer stop()
	}
	if ctx != nil || stop != nil || err == nil || err.Error() != "host cancellation signal did not connect" {
		t.Fatalf("unexpected startup outcome: %v", err)
	}
	conn, dialErr := net.DialTimeout("tcp", addr, time.Second)
	if conn != nil {
		conn.Close()
	}
	if !isRefusedDial(runtime.GOOS, dialErr) {
		t.Fatalf("failed startup left listener reachable or probe invalid: %v", dialErr)
	}
}

func TestStreamSignalParentCanceledBeforeConnect(t *testing.T) {
	parent, cancel := context.WithCancel(context.Background())
	defer cancel()
	address := make(chan string, 1)
	release := make(chan struct{})
	returned := make(chan struct{})
	defer func() { close(release); <-returned }()
	call := func(_ string, args any) (json.RawMessage, error) {
		defer close(returned)
		u, err := url.Parse(args.(map[string]any)["url"].(string))
		if err != nil {
			return nil, err
		}
		address <- u.Host
		<-release
		return nil, nil
	}
	result := make(chan error, 1)
	go func() {
		_, stop, err := streamSignal(parent, "delayed", call)
		if stop != nil {
			stop()
		}
		result <- err
	}()
	var addr string
	select {
	case addr = <-address:
	case <-time.After(time.Second):
		t.Fatal("observer was not started")
	}
	probe := func() error {
		conn, err := net.DialTimeout("tcp", addr, time.Second)
		if conn != nil {
			conn.Close()
		}
		return err
	}
	if err := probe(); err != nil {
		t.Fatalf("listener not reachable before cancellation: %v", err)
	}
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("unexpected startup error: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("startup waited for the delayed host callback")
	}
	if err := probe(); !isRefusedDial(runtime.GOOS, err) {
		t.Fatalf("listener after cancellation: %v", err)
	}
}

func TestStreamSignalClosesObserverAndListener(t *testing.T) {
	for _, abort := range []bool{false, true} {
		name := "normal"
		if abort {
			name = "aborted"
		}
		t.Run(name, func(t *testing.T) {
			parent, expire := context.WithTimeout(context.Background(), 3*time.Second)
			defer expire()
			observer, disconnect := context.WithCancel(parent)
			defer disconnect()
			addr := make(chan string, 1)
			returned := make(chan struct{})
			client := http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
			call := func(method string, args any) (json.RawMessage, error) {
				defer close(returned)
				m := args.(map[string]any)
				if method != "host.http.do" || m["host_callback_id"] != "scope" || m["method"] != "GET" || len(m) != 3 {
					t.Error("unexpected signal RPC fields")
					return nil, errors.New("invalid signal")
				}
				u, err := url.Parse(m["url"].(string))
				if err != nil {
					return nil, err
				}
				addr <- u.Host
				req, err := http.NewRequestWithContext(observer, "GET", u.String(), nil)
				if err != nil {
					return nil, err
				}
				res, err := client.Do(req)
				if err == nil {
					res.Body.Close()
				}
				return nil, err
			}
			ctx, stop, err := streamSignal(parent, "scope", call)
			if err != nil {
				t.Fatal(err)
			}
			defer stop()
			if abort {
				disconnect()
				select {
				case <-ctx.Done():
				case <-time.After(time.Second):
					t.Fatal("observer disconnect did not cancel turn")
				}
			} else if ctx.Err() != nil {
				t.Fatal("live observer canceled turn")
			}
			stop()
			select {
			case <-returned:
			case <-time.After(time.Second):
				t.Fatal("host observer remained pending")
			}
			conn, err := net.DialTimeout("tcp", <-addr, time.Second)
			if err == nil {
				conn.Close()
				t.Fatal("turn listener remained open")
			}
			if !isRefusedDial(runtime.GOOS, err) {
				t.Fatalf("unexpected dial failure: %v", err)
			}
		})
	}
}
