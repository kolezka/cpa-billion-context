package main

import "fmt"

// callMethod converts a panic into a plugin error: inside the c-shared library it would kill the host process.
func callMethod(method string, raw []byte, handle func(string, []byte) ([]byte, error)) (out []byte, err error) {
	defer func() {
		if p := recover(); p != nil {
			out, err = nil, fmt.Errorf("bili-executor %s panicked: %v", method, p)
		}
	}()
	return handle(method, raw)
}
