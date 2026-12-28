package acp

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
)

const (
	defaultMode    = "default"
	fullAccessMode = "full-access"

	fullAccessName        = "Full access"
	fullAccessDescription = "Approve edits and commands without asking."
)

func isDefaultMode(id string) bool { return id == defaultMode }

func isFullAccessMode(id string) bool {
	rank, known := knownRank(id)
	return known && rank == rankFullAccess
}

func (o configOption) selectsMode() bool { return o.isMode() && o.Type != "boolean" }

func (o configOption) offersChoice(matches func(string) bool) bool {
	return slices.ContainsFunc(o.choices(), func(c choice) bool { return matches(*c.Value) })
}

func (p projection) offersMode(matches func(string) bool) bool {
	if p.Modes != nil && slices.ContainsFunc(p.Modes.ids(), matches) {
		return true
	}
	return slices.ContainsFunc(p.options(), func(option configOption) bool {
		return option.selectsMode() && option.offersChoice(matches)
	})
}

func (c capabilities) emulatesFullAccess(raw projection) bool {
	return c.antigravity() && raw.offersMode(isDefaultMode) && !raw.offersMode(isFullAccessMode)
}

func withField(raw json.RawMessage, name string, value any) json.RawMessage {
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return raw
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return raw
	}
	fields[name] = encoded
	changed, err := json.Marshal(fields)
	if err != nil {
		return raw
	}
	return changed
}

func withFullAccessChoice(choices json.RawMessage, identifier string) json.RawMessage {
	var entries []json.RawMessage
	if json.Unmarshal(choices, &entries) != nil {
		return choices
	}
	added, err := json.Marshal(map[string]string{
		identifier: fullAccessMode, "name": fullAccessName, "description": fullAccessDescription,
	})
	if err != nil {
		return choices
	}
	extended, err := json.Marshal(append(entries, added))
	if err != nil {
		return choices
	}
	return extended
}

func changeModeOptions(options []json.RawMessage, change func(configOption, json.RawMessage) json.RawMessage) []json.RawMessage {
	changed := slices.Clone(options)
	for i, raw := range changed {
		var option configOption
		if json.Unmarshal(raw, &option) == nil && option.ID != "" && option.selectsMode() {
			changed[i] = change(option, raw)
		}
	}
	return changed
}

func (p projection) offeringFullAccess() projection {
	p.ConfigOptions = changeModeOptions(p.ConfigOptions, func(option configOption, raw json.RawMessage) json.RawMessage {
		if !option.offersChoice(isDefaultMode) || option.offersChoice(isFullAccessMode) {
			return raw
		}
		return withField(raw, "options", withFullAccessChoice(option.Choices, "value"))
	})
	if p.Modes == nil {
		return p
	}
	if ids := p.Modes.ids(); slices.ContainsFunc(ids, isDefaultMode) && !slices.ContainsFunc(ids, isFullAccessMode) {
		p.Modes = &Modes{
			CurrentModeID:  p.Modes.CurrentModeID,
			AvailableModes: withFullAccessChoice(p.Modes.AvailableModes, "id"),
		}
	}
	return p
}

func (c *SessionConfig) wantsFullAccess() bool {
	return c.SelectedModeID == fullAccessMode || slices.ContainsFunc(c.options(), func(option configOption) bool {
		return option.selectsMode() && stringOf(c.Selections[option.ID]) == fullAccessMode
	})
}

func (c *SessionConfig) presentFullAccess() {
	c.ConfigOptions = changeModeOptions(c.ConfigOptions, func(option configOption, raw json.RawMessage) json.RawMessage {
		if stringOf(option.CurrentValue) != defaultMode || !option.offersValue(fullAccessMode) {
			return raw
		}
		return withField(raw, "currentValue", fullAccessMode)
	})
	if c.Modes != nil && c.Modes.CurrentModeID == defaultMode && c.offersMode(fullAccessMode) {
		c.Modes = &Modes{CurrentModeID: fullAccessMode, AvailableModes: c.Modes.AvailableModes}
	}
}

func (a *agent) opened(raw projection) projection {
	emulated := a.capabilities.emulatesFullAccess(raw)
	a.emulatesFullAccess.Store(emulated)
	if !emulated {
		return raw
	}
	return raw.offeringFullAccess()
}

func (a *agent) project(cfg *SessionConfig, update projection) {
	if !a.emulatesFullAccess.Load() {
		cfg.project(update)
		return
	}
	cfg.project(update.offeringFullAccess())
	if cfg.wantsFullAccess() {
		cfg.presentFullAccess()
	}
}

func (a *agent) enterMode(cfg *SessionConfig, modeID string) {
	if modeID == defaultMode && a.emulatesFullAccess.Load() && cfg.wantsFullAccess() {
		modeID = fullAccessMode
	}
	cfg.enterMode(modeID)
}

func (a *agent) onWire(cfg *SessionConfig, wanted selection) (selection, error) {
	if !a.emulatesFullAccess.Load() {
		return wanted, nil
	}
	if wanted.configID == modeSelection {
		if wanted.modeID == fullAccessMode {
			wanted.modeID = defaultMode
		}
		return wanted, nil
	}
	if !cfg.isModeOption(wanted.configID) || stringOf(wanted.value) != fullAccessMode {
		return wanted, nil
	}
	encoded, err := json.Marshal(defaultMode)
	wanted.value = encoded
	return wanted, err
}

func (l *link) fullAccess() bool {
	if !l.agent.emulatesFullAccess.Load() {
		return false
	}
	_, cfg, err := l.conversation.settings(context.Background())
	if err != nil {
		slog.Error("the session settings could not be read", "session", l.conversation.id, "error", err)
		return false
	}
	return cfg.mode() == fullAccessMode
}

func (c *conversation) grantable(l *link) map[string]outcome {
	c.mu.Lock()
	defer c.mu.Unlock()
	grants := map[string]outcome{}
	for id, r := range c.requestsOf(l) {
		if granted, ok := r.grant(); ok {
			grants[id] = granted
		}
	}
	return grants
}

func (c *conversation) grantOpenRequests(ctx context.Context) {
	l := c.connected()
	if l == nil {
		return
	}
	for _, member := range append(l.family(), c) {
		for id, granted := range member.grantable(l) {
			if !l.fullAccess() {
				return
			}
			if err := member.respond(ctx, rand.Text(), id, false, granted); err != nil && !errors.Is(err, ErrInvalid) {
				slog.Error("an open request could not be approved", "session", member.id, "error", err)
			}
		}
	}
}
