package main

import "testing"

func TestQuiesceCannotAcknowledgeHeldTurn(t *testing.T) {
	var a turnAdmission
	if err := a.begin(); err != nil {
		t.Fatal(err)
	}
	if err := a.quiesce(); err == nil {
		t.Fatal("accepted quiescence with a held turn")
	}
	a.end()
	if err := a.quiesce(); err != nil {
		t.Fatal(err)
	}
	if err := a.begin(); err == nil {
		t.Fatal("admitted turn after quiescence")
	}
	a.resume()
	if err := a.begin(); err != nil {
		t.Fatal(err)
	}
	a.end()
}
