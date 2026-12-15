package main

import (
	"bytes"
	"encoding/json"
	"maps"
	"slices"
	"strings"
)

// Mirror the directory the host actually sent this client, not a union of credentials.
// Static bc/ rows can predate that directory, so rebuild them from the plain rows.
func mirrorCatalog(body []byte, format string) ([]byte, error) {
	var catalog map[string]any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if err := decoder.Decode(&catalog); err != nil {
		return nil, err
	}
	list, key, resource := "data", "id", ""
	rows, ok := catalog[list].([]any)
	if !ok {
		list, key = "models", "slug"
		rows, ok = catalog[list].([]any)
		if !ok {
			return nil, nil
		}
		if format == "gemini" {
			key, resource = "name", "models/"
		}
	}
	plain := make([]any, 0, len(rows))
	aliases := make([]any, 0, len(rows))
	seen := make(map[string]bool)
	changed := false
	for _, raw := range rows {
		row, _ := raw.(map[string]any)
		value, _ := row[key].(string)
		id, valid := strings.CutPrefix(value, resource)
		if format == "claude" && key == "id" {
			id = claudeCatalogID(id)
		}
		if valid && strings.HasPrefix(id, modelPrefix) {
			changed = true
			continue
		}
		plain = append(plain, raw)
		if !valid || id == "" || id != strings.TrimSpace(id) || seen[id] {
			continue
		}
		seen[id] = true
		alias := maps.Clone(row)
		alias[key] = resource + modelPrefix + id
		if row["model"] == value && key == "id" {
			alias["model"] = modelPrefix + id
			prefixCatalogLabel(alias, "name")
		}
		prefixCatalogLabel(alias, "display_name")
		prefixCatalogLabel(alias, "displayName")
		aliases = append(aliases, alias)
		changed = true
	}
	if !changed {
		return nil, nil
	}
	result := append(plain, aliases...)
	catalog[list] = result
	if key == "id" {
		for field, index := range map[string]int{"first_id": 0, "last_id": len(result) - 1} {
			if _, ok := catalog[field]; !ok {
				continue
			}
			id := ""
			if len(result) > 0 {
				row, _ := result[index].(map[string]any)
				id, _ = row[key].(string)
			}
			catalog[field] = id
		}
	}
	return json.Marshal(catalog)
}

func prefixCatalogLabel(row map[string]any, field string) {
	if label, ok := row[field].(string); ok && label != "" {
		row[field] = modelPrefix + label
	}
}

// CLIProxyAPI encodes non-Claude IDs in Anthropic lists before running interceptors.
// Preserve the plain wire row, but route its alias to the actual underlying model.
func claudeCatalogID(id string) string {
	if encoded, ok := strings.CutPrefix(id, "claude-fable-5-dd-"); ok && encoded != "" {
		chars := []rune(encoded)
		slices.Reverse(chars)
		return string(chars)
	}
	return id
}
