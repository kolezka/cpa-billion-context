package main

import (
	"bytes"
	"encoding/json"
	"errors"
)

// withTopLevelModel replaces only the top-level "model" value and keeps every other byte, so Bili
// sees the client's original field order and formatting. A body without a top-level model is unchanged.
func withTopLevelModel(raw []byte, model string) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return nil, errors.New("expected a JSON object body")
	}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return nil, err
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return nil, err
		}
		if key != "model" {
			continue
		}
		end := int(dec.InputOffset())
		start := end - len(value)
		if start < 0 || !bytes.Equal(raw[start:end], value) {
			return nil, errors.New("could not locate model value")
		}
		quoted, _ := json.Marshal(model)
		return append(append(append([]byte(nil), raw[:start]...), quoted...), raw[end:]...), nil
	}
	return raw, nil
}
