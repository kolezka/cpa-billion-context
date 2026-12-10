package main

import (
	"context"
	"net/http"
	"testing"
)

// Bili forwards the client's credential on its callback; the hub must not hand it to the turn handler.
func TestCallbackHubDropsClientCredentials(t *testing.T) {
	origin, err := hub.start()
	if err != nil {
		t.Fatal(err)
	}
	seen := make(chan http.Header, 1)
	nonce, unregister, err := hub.register(context.Background(), func(string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { seen <- r.Header.Clone() })
	})
	if err != nil {
		t.Fatal(err)
	}
	defer unregister()
	req, _ := http.NewRequest(http.MethodPost, origin+"/v1/messages", nil)
	req.Header.Set(turnHeader, nonce)
	for _, name := range clientCredentialHeaders {
		req.Header.Set(name, "client-secret")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	got := <-seen
	if got.Get("Authorization") != "Bearer "+nonce {
		t.Fatalf("Authorization = %q, want the turn nonce", got.Get("Authorization"))
	}
	for _, name := range clientCredentialHeaders[1:] {
		if got.Get(name) != "" {
			t.Fatalf("%s reached the turn handler", name)
		}
	}
}
