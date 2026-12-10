package main

import "sync"

// A streaming executor call stays active until its asynchronous close callback returns.
type turnAdmission struct {
	mu      sync.Mutex
	active  int
	stopped bool
}

var admission turnAdmission

func (a *turnAdmission) begin() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.stopped {
		return &envelopeError{Code: "plugin_quiesced", Message: "Bili plugin is not accepting turns", HTTPStatus: 503}
	}
	a.active++
	return nil
}
func (a *turnAdmission) end() { a.mu.Lock(); defer a.mu.Unlock(); a.active-- }
func (a *turnAdmission) quiesce() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.active != 0 {
		return &envelopeError{Code: "active_turns", Message: "Bili turns are still active", HTTPStatus: 503}
	}
	a.stopped = true
	return nil
}
func (a *turnAdmission) resume() { a.mu.Lock(); defer a.mu.Unlock(); a.stopped = false }
