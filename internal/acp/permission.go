package acp

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
)

const (
	rankPlan = iota
	rankSupervised
	rankAcceptEdits
	rankAuto
	rankFullAccess
)

const (
	collaborationMode = "collaboration_mode"
	planMode          = "plan"
)

var (
	modeSeparators = strings.NewReplacer("-", "", "_", "", " ", "")

	modesByRank = [...][]string{
		rankPlan:        {planMode, "dontask"},
		rankSupervised:  {"default", "ask", "manual", "strict", "readonly"},
		rankAcceptEdits: {"acceptedits", "autoedit", "edit"},
		rankAuto:        {"auto", "workspacewrite", "agent", "code"},
		rankFullAccess:  {"full", "fullaccess", "agentfull", "agentfullaccess", "bypasspermissions", "yolo", "alwaysproceed", "turbo"},
	}
)

func normalizedMode(id string) string { return strings.ToLower(modeSeparators.Replace(id)) }

func knownRank(id string) (int, bool) {
	normalized := normalizedMode(id)
	for rank, modes := range modesByRank {
		if slices.Contains(modes, normalized) {
			return rank, true
		}
	}
	return 0, false
}

func withinRank(id string, limit int) bool {
	rank, known := knownRank(id)
	return known && rank <= limit
}

func (o configOption) isCollaborationMode() bool { return o.ID == collaborationMode }

func (o configOption) isPermissionMode() bool { return o.isMode() && !o.isCollaborationMode() }

func (o configOption) selectsPermissionMode() bool {
	return o.selectsMode() && !o.isCollaborationMode()
}

func (c *SessionConfig) collaboratesInPlan() bool {
	return slices.ContainsFunc(c.options(), func(option configOption) bool {
		if !option.isCollaborationMode() {
			return false
		}
		current, selected := c.Selections[option.ID]
		if !selected {
			current = option.CurrentValue
		}
		return normalizedMode(stringOf(current)) == planMode
	})
}

func (c *SessionConfig) rank() int {
	if c.collaboratesInPlan() {
		return rankPlan
	}
	if rank, known := knownRank(c.mode()); known {
		return rank
	}
	return rankSupervised
}

func restrain(parentMode string, parentRank int, allowSupervisedFallback bool, current string, offers []string) (string, bool) {
	for _, id := range []string{current, parentMode} {
		if withinRank(id, parentRank) && slices.Contains(offers, id) {
			return id, true
		}
	}
	for rank := parentRank; rank >= rankPlan; rank-- {
		if id, offered := offeredAt(rank, offers); offered {
			return id, true
		}
	}
	if allowSupervisedFallback && parentRank < rankSupervised {
		if id, offered := offeredAt(rankSupervised, offers); offered {
			return id, true
		}
	}
	return "", len(offers) == 0
}

func offeredAt(rank int, offers []string) (string, bool) {
	index := slices.IndexFunc(offers, func(id string) bool {
		offered, known := knownRank(id)
		return known && offered == rank
	})
	if index < 0 {
		return "", false
	}
	return offers[index], true
}

func (m *Manager) confine(ctx context.Context, parent *SessionConfig, child *NewSession, allowSupervisedFallback bool) error {
	if parent.rank() >= rankFullAccess {
		return nil
	}
	offered, err := m.Probe(ctx, child.Host, child.Target, nil)
	if err != nil {
		return err
	}
	return child.confineTo(parent, offered, allowSupervisedFallback)
}

func (child *NewSession) confineTo(parent *SessionConfig, offered TargetInfo, allowSupervisedFallback bool) error {
	parentRank, parentMode := parent.rank(), parent.mode()
	if parentRank >= rankFullAccess {
		return nil
	}
	plansTogether := false
	var err error
	if parentRank == rankPlan {
		if plansTogether, err = child.collaborateInPlan(offered); err != nil {
			return err
		}
	}
	exceeds := fmt.Errorf("%w: %s offers no permission mode within that of this session", ErrInvalid, child.Target)
	confined := ""
	for _, option := range offered.options() {
		if !option.isPermissionMode() {
			continue
		}
		var offers []string
		for _, choice := range option.choices() {
			offers = append(offers, *choice.Value)
		}
		current := cmp.Or(stringOf(child.ConfigOptions[option.ID]), stringOf(option.CurrentValue))
		if slices.Contains(offers, child.ModeID) {
			current = child.ModeID
		}
		var restrained bool
		if confined, restrained = restrain(parentMode, parentRank, allowSupervisedFallback || plansTogether, current, offers); !restrained {
			return exceeds
		}
		if err := child.selectOption(option.ID, confined); err != nil {
			return err
		}
	}
	if offered.Modes != nil {
		current, ids := cmp.Or(child.ModeID, offered.Modes.CurrentModeID), offered.Modes.ids()
		if slices.Contains(ids, confined) {
			current = confined
		}
		var restrained bool
		if child.ModeID, restrained = restrain(parentMode, parentRank, allowSupervisedFallback || plansTogether, current, ids); !restrained {
			return exceeds
		}
	}
	if !allowSupervisedFallback && child.rankOn(offered) > parentRank {
		return exceeds
	}
	return nil
}

func (s *NewSession) collaborateInPlan(offered TargetInfo) (bool, error) {
	for _, option := range offered.options() {
		if !option.isCollaborationMode() {
			continue
		}
		for _, choice := range option.choices() {
			if normalizedMode(*choice.Value) == planMode {
				return true, s.selectOption(option.ID, *choice.Value)
			}
		}
	}
	return false, nil
}

func (s *NewSession) selectPlanCollaboration(offered TargetInfo, wanted string) (bool, error) {
	for _, option := range offered.options() {
		if !option.isCollaborationMode() {
			continue
		}
		plans := slices.DeleteFunc(option.choices(), func(c choice) bool { return normalizedMode(*c.Value) != planMode })
		value, err := chosenFrom(plans, "mode", wanted, hasValue, isNamed)
		if err != nil {
			continue
		}
		if err := s.selectOption(option.ID, value); err != nil {
			return true, err
		}
		parent := newSessionConfig(nil, planMode)
		return true, s.confineTo(&parent, offered, true)
	}
	return false, nil
}

func (s *NewSession) leavePlanCollaboration(offered TargetInfo) error {
	for _, option := range offered.options() {
		if !option.isCollaborationMode() {
			continue
		}
		if normalizedMode(cmp.Or(stringOf(s.ConfigOptions[option.ID]), stringOf(option.CurrentValue))) != planMode {
			continue
		}
		for _, c := range option.choices() {
			if normalizedMode(*c.Value) != planMode {
				return s.selectOption(option.ID, *c.Value)
			}
		}
	}
	return nil
}

func (s *NewSession) rankOn(offered TargetInfo) int {
	cfg := newSessionConfig(maps.Clone(s.ConfigOptions), s.ModeID)
	cfg.project(offered.projection)
	cfg.pruneUnoffered()
	return cfg.rank()
}

func (s *NewSession) selectMode(offered TargetInfo, wanted string, limit int) error {
	options := offered.options()
	index := slices.IndexFunc(options, configOption.selectsPermissionMode)
	var choices []choice
	switch {
	case index >= 0:
		choices = options[index].choices()
	case offered.Modes != nil:
		choices = offered.Modes.choices()
	default:
		return fmt.Errorf("%w: %s offers no mode to choose", ErrInvalid, s.Target)
	}
	id, err := chosenFrom(choices, "mode", wanted, hasValue, isNamed)
	if err != nil {
		if planned, planErr := s.selectPlanCollaboration(offered, wanted); planned {
			return planErr
		}
		return err
	}
	if !withinRank(id, limit) {
		return fmt.Errorf("%w: mode %q exceeds the permission mode of this session", ErrInvalid, id)
	}
	if normalizedMode(id) != planMode {
		if err := s.leavePlanCollaboration(offered); err != nil {
			return err
		}
	}
	if index >= 0 {
		s.ModeID = ""
		return s.selectOption(options[index].ID, id)
	}
	maps.DeleteFunc(s.ConfigOptions, func(id string, _ json.RawMessage) bool { return configOption{ID: id}.selectsPermissionMode() })
	s.ModeID = id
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
