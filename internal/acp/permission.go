package acp

import (
	"cmp"
	"context"
	"encoding/json"
	"slices"
	"strings"
)

var (
	modeSeparators = strings.NewReplacer("-", "", "_", "", " ", "")

	restrictedModes = []string{"readonly", "plan", "ask", "default", "manual", "strict", "dontask"}
	autonomousModes = []string{
		"auto", "autoedit", "edit", "acceptedits", "code", "agent",
		"full", "fullaccess", "agentfull", "agentfullaccess", "bypasspermissions", "yolo",
	}
)

func modeIn(modes []string, id string) bool {
	return slices.Contains(modes, strings.ToLower(modeSeparators.Replace(id)))
}

func (m *Manager) confine(ctx context.Context, parentMode string, child *NewSession) error {
	if modeIn(autonomousModes, parentMode) {
		return nil
	}
	offered, err := m.Probe(ctx, child.Host, child.Target, nil)
	if err != nil {
		return err
	}
	restrain := func(current string, offers []string) string {
		if modeIn(restrictedModes, current) {
			return current
		}
		if slices.Contains(offers, parentMode) {
			return parentMode
		}
		index := slices.IndexFunc(offers, func(id string) bool { return modeIn(restrictedModes, id) })
		if index < 0 {
			return ""
		}
		return offers[index]
	}
	for _, option := range offered.options() {
		if !option.isMode() {
			continue
		}
		var offers []string
		for _, choice := range option.choices() {
			offers = append(offers, *choice.Value)
		}
		current := cmp.Or(stringOf(child.ConfigOptions[option.ID]), stringOf(option.CurrentValue))
		if err := child.selectOption(option.ID, restrain(current, offers)); err != nil {
			return err
		}
	}
	if offered.Modes != nil {
		child.ModeID = restrain(cmp.Or(child.ModeID, offered.Modes.CurrentModeID), offered.Modes.ids())
	}
	return nil
}

func (s *NewSession) selectOption(id, value string) error {
	if value == "" {
		delete(s.ConfigOptions, id)
		return nil
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if s.ConfigOptions == nil {
		s.ConfigOptions = map[string]json.RawMessage{}
	}
	s.ConfigOptions[id] = encoded
	return nil
}
