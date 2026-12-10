package main

import (
	"slices"
	"strings"
)

const modelPrefix = "bc/"

type advertisedModel struct {
	ID, Object, DisplayName, OwnedBy string
	UserDefined                      bool
}

// modelCatalog advertises bc/<id> for every model the host's credentials serve. The host reads it only at
// start, on config reload and on plugin load, so a credential added later shows up after the next reload.
func modelCatalog(call hostCall) ([]advertisedModel, error) {
	var reply struct {
		Credentials []struct{ Models []string } `json:"credentials"`
	}
	if err := callInto(call, "host.auth.models", map[string]string{"auth_index": ""}, &reply); err != nil {
		return nil, err
	}
	var ids []string
	for _, credential := range reply.Credentials {
		for _, id := range credential.Models {
			if id != "" && id == strings.TrimSpace(id) && !strings.HasPrefix(id, modelPrefix) {
				ids = append(ids, id)
			}
		}
	}
	slices.Sort(ids)
	ids = slices.Compact(ids)
	models := make([]advertisedModel, 0, len(ids))
	for _, id := range ids {
		models = append(models, advertisedModel{ID: modelPrefix + id, Object: "model", DisplayName: modelPrefix + id, OwnedBy: identifier, UserDefined: true})
	}
	return models, nil
}

// turnModel returns the underlying model for a Bili turn. A bare <id> reaches the executor only after
// routeModel claimed it, so it is not rechecked against the mode: a reload in between must not fail it.
func turnModel(requested string) (string, bool) {
	model := strings.TrimPrefix(requested, modelPrefix)
	if model == "" || model != strings.TrimSpace(model) || strings.HasPrefix(model, modelPrefix) {
		return "", false
	}
	return model, true
}
