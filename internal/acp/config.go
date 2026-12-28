package acp

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"

	"github.com/shuymn/chaldea/internal/store"
)

const modeSelection = ""

type Modes struct {
	CurrentModeID  string          `json:"currentModeId"`
	AvailableModes json.RawMessage `json:"availableModes"`
}

type Usage struct {
	Used int64 `json:"used"`
	Size int64 `json:"size"`
}

type SessionConfig struct {
	ConfigOptions  []json.RawMessage          `json:"configOptions"`
	Modes          *Modes                     `json:"modes"`
	Selections     map[string]json.RawMessage `json:"selections"`
	SelectedModeID string                     `json:"selectedModeId"`
	Usage          *Usage                     `json:"usage"`
}

type projection struct {
	ConfigOptions []json.RawMessage `json:"configOptions"`
	Modes         *Modes            `json:"modes"`
}

func (p projection) values() map[string]json.RawMessage {
	values := map[string]json.RawMessage{}
	for _, option := range p.options() {
		if scalar(option.CurrentValue) != nil {
			values[option.ID] = option.CurrentValue
		}
	}
	return values
}

type configOption struct {
	ID           string          `json:"id"`
	Category     string          `json:"category"`
	Type         string          `json:"type"`
	CurrentValue json.RawMessage `json:"currentValue"`
	Choices      json.RawMessage `json:"options"`
}

type choice struct {
	Value *string `json:"value"`
	Name  string  `json:"name"`
}

func (c choice) String() string {
	if c.Name == "" || c.Name == *c.Value {
		return *c.Value
	}
	return fmt.Sprintf("%s (%s)", *c.Value, c.Name)
}

func (o configOption) choices() []choice {
	var entries []struct {
		choice
		Group []choice `json:"options"`
	}
	if json.Unmarshal(o.Choices, &entries) != nil {
		return nil
	}
	var offered []choice
	for _, entry := range entries {
		for _, c := range append(entry.Group, entry.choice) {
			if c.Value != nil {
				offered = append(offered, c)
			}
		}
	}
	return offered
}

func (o configOption) offersValue(value string) bool {
	return o.offersChoice(func(offered string) bool { return offered == value })
}

func (o configOption) offers(value json.RawMessage) bool {
	wanted := scalar(value)
	if _, boolean := wanted.(bool); boolean || o.Type == "boolean" {
		return boolean && o.Type == "boolean"
	}
	return slices.ContainsFunc(o.choices(), func(c choice) bool { return *c.Value == wanted })
}

type selection struct {
	configID string
	value    json.RawMessage
	modeID   string
}

type selectionKey struct {
	configID string
	value    any
	modeID   string
}

func (s selection) key() selectionKey {
	return selectionKey{configID: s.configID, value: scalar(s.value), modeID: s.modeID}
}

func (s selection) request(acpSessionID string) (method string, params map[string]any) {
	if s.configID == modeSelection {
		return "session/set_mode", map[string]any{"sessionId": acpSessionID, "modeId": s.modeID}
	}
	params = map[string]any{"sessionId": acpSessionID, "configId": s.configID, "value": s.value}
	if _, ok := scalar(s.value).(bool); ok {
		params["type"] = "boolean"
	}
	return "session/set_config_option", params
}

func scalar(raw json.RawMessage) any {
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return nil
	}
	switch value.(type) {
	case string, bool:
		return value
	default:
		return nil
	}
}

func validateSelections(selections map[string]json.RawMessage) error {
	for id, value := range selections {
		if id == "" || scalar(value) == nil {
			return fmt.Errorf("%w: config option %q needs a string or boolean value", ErrInvalid, id)
		}
	}
	return nil
}

type Defaults struct {
	ConfigOptions map[string]json.RawMessage `json:"configOptions,omitempty"`
	ModeID        string                     `json:"modeId,omitempty"`
}

type HostDefaults struct {
	Targets map[string]Defaults `json:"targets"`
}

func ParseDefaults(raw json.RawMessage, target string) (HostDefaults, error) {
	var stored *struct {
		HostDefaults
		Defaults
	}
	if json.Unmarshal(raw, &stored) != nil || stored == nil {
		return HostDefaults{}, fmt.Errorf("%w: the default configuration must be an object with targets", ErrInvalid)
	}
	if err := validateSelections(stored.ConfigOptions); err != nil {
		return HostDefaults{}, err
	}
	defaults := stored.HostDefaults
	if defaults.Targets == nil {
		defaults.Targets = map[string]Defaults{}
		if target != "" && (len(stored.ConfigOptions) > 0 || stored.ModeID != "") {
			defaults.Targets[target] = stored.Defaults
		}
	}
	for _, d := range defaults.Targets {
		if err := validateSelections(d.ConfigOptions); err != nil {
			return HostDefaults{}, err
		}
	}
	return defaults, nil
}

func (d HostDefaults) ForTarget(target string) Defaults { return d.Targets[target] }

func (c *SessionConfig) options() []configOption {
	return projection{ConfigOptions: c.ConfigOptions}.options()
}

func (p projection) options() []configOption {
	options := make([]configOption, 0, len(p.ConfigOptions))
	for _, raw := range p.ConfigOptions {
		var option configOption
		if json.Unmarshal(raw, &option) == nil && option.ID != "" {
			options = append(options, option)
		}
	}
	return options
}

func (c *SessionConfig) project(update projection) {
	if update.ConfigOptions != nil {
		c.ConfigOptions = update.ConfigOptions
	}
	if update.Modes != nil {
		c.Modes = update.Modes
	}
	if update.ConfigOptions != nil {
		c.followModeOption()
	}
}

func (c *SessionConfig) followModeOption() {
	for _, option := range c.options() {
		if current := stringOf(option.CurrentValue); option.selectsMode() && c.offersMode(current) {
			c.Modes = &Modes{CurrentModeID: current, AvailableModes: c.Modes.AvailableModes}
			return
		}
	}
}

func (c *SessionConfig) enterMode(modeID string) {
	available := json.RawMessage(`[]`)
	if c.Modes != nil {
		available = c.Modes.AvailableModes
	}
	c.Modes = &Modes{CurrentModeID: modeID, AvailableModes: available}
	c.ConfigOptions = changeModeOptions(c.ConfigOptions, func(option configOption, raw json.RawMessage) json.RawMessage {
		if !option.offersValue(modeID) || stringOf(option.CurrentValue) == modeID {
			return raw
		}
		return withField(raw, "currentValue", modeID)
	})
}

func (c *SessionConfig) isModeOption(id string) bool {
	if len(c.ConfigOptions) == 0 {
		return configOption{ID: id}.selectsMode()
	}
	return slices.ContainsFunc(c.options(), func(option configOption) bool { return option.ID == id && option.selectsMode() })
}

func (o configOption) isModel() bool { return o.Category == "model" || o.ID == "model" }

func (o configOption) isMode() bool { return o.Category == "mode" || o.ID == "mode" }

func (o configOption) isEffort() bool {
	return o.Category == "thought_level" || slices.Contains([]string{"thought_level", "effort", "reasoning_effort"}, o.ID)
}

func (o configOption) rank() int {
	switch {
	case o.isModel():
		return 0
	case o.isMode():
		return 2
	default:
		return 1
	}
}

func (c *SessionConfig) next(attempted map[selectionKey]bool) (selection, bool) {
	options := c.options()
	slices.SortStableFunc(options, func(a, b configOption) int { return a.rank() - b.rank() })
	for _, option := range options {
		wanted, selected := c.Selections[option.ID]
		s := selection{configID: option.ID, value: wanted}
		if !selected || attempted[s.key()] || scalar(wanted) == scalar(option.CurrentValue) {
			continue
		}
		if option.isModel() || option.offers(wanted) {
			return s, true
		}
	}
	s := selection{modeID: c.SelectedModeID}
	if c.Modes != nil && !attempted[s.key()] && c.SelectedModeID != "" && c.SelectedModeID != c.Modes.CurrentModeID && c.offersMode(c.SelectedModeID) {
		return s, true
	}
	return selection{}, false
}

func (c *SessionConfig) inherited() (selections map[string]json.RawMessage, modeID string) {
	selections = maps.Clone(c.Selections)
	offersMode := false
	for _, option := range c.options() {
		if !option.isCollaborationMode() && (c.SelectedModeID != "" || !option.isMode()) {
			continue
		}
		offersMode = offersMode || option.isPermissionMode()
		if _, selected := selections[option.ID]; !selected && scalar(option.CurrentValue) != nil {
			if selections == nil {
				selections = map[string]json.RawMessage{}
			}
			selections[option.ID] = option.CurrentValue
		}
	}
	if c.SelectedModeID != "" || offersMode || c.Modes == nil {
		return selections, c.SelectedModeID
	}
	return selections, c.Modes.CurrentModeID
}

func InheritedDefaults(parent store.Session) (Defaults, error) {
	var cfg SessionConfig
	if err := json.Unmarshal(parent.Config, &cfg); err != nil {
		return Defaults{}, err
	}
	selections, modeID := cfg.inherited()
	if selections == nil {
		selections = map[string]json.RawMessage{}
	}
	for _, option := range cfg.options() {
		if _, selected := selections[option.ID]; !selected && !option.isMode() && scalar(option.CurrentValue) != nil {
			selections[option.ID] = option.CurrentValue
		}
	}
	return Defaults{ConfigOptions: selections, ModeID: modeID}, nil
}

func (c *SessionConfig) mode() string {
	selections, modeID := c.inherited()
	for _, option := range c.options() {
		if modeID == "" && option.isPermissionMode() {
			modeID = stringOf(selections[option.ID])
		}
	}
	return modeID
}

func (c *SessionConfig) model() string {
	for _, option := range c.options() {
		if !option.isModel() {
			continue
		}
		if selected, ok := scalar(c.Selections[option.ID]).(string); ok {
			return selected
		}
		current, _ := scalar(option.CurrentValue).(string)
		return current
	}
	selected, _ := scalar(c.Selections["model"]).(string)
	return selected
}

func (c *SessionConfig) offersOption(id string) bool {
	return slices.ContainsFunc(c.options(), func(option configOption) bool { return option.ID == id })
}

type catalogs []*SessionConfig

func (offers catalogs) option(id string) bool {
	return slices.ContainsFunc(offers, func(c *SessionConfig) bool { return c.offersOption(id) }) ||
		!slices.ContainsFunc(offers, func(c *SessionConfig) bool { return len(c.ConfigOptions) > 0 })
}

func (offers catalogs) mode(id string) bool {
	return slices.ContainsFunc(offers, func(c *SessionConfig) bool { return c.offersMode(id) }) ||
		!slices.ContainsFunc(offers, func(c *SessionConfig) bool { return c.Modes != nil })
}

func (offers catalogs) isModeOption(id string) bool {
	return slices.ContainsFunc(offers, func(c *SessionConfig) bool { return c.isModeOption(id) })
}

func (c *SessionConfig) offersMode(id string) bool {
	if c.Modes == nil {
		return false
	}
	return slices.Contains(c.Modes.ids(), id)
}

func (m *Modes) ids() []string {
	choices := m.choices()
	ids := make([]string, len(choices))
	for i, mode := range choices {
		ids[i] = *mode.Value
	}
	return ids
}

func (m *Modes) choices() []choice {
	var modes []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if json.Unmarshal(m.AvailableModes, &modes) != nil {
		return nil
	}
	choices := make([]choice, len(modes))
	for i, mode := range modes {
		choices[i] = choice{Value: &mode.ID, Name: mode.Name}
	}
	return choices
}

func (c *SessionConfig) adopt(ids ...string) {
	for _, option := range c.options() {
		if _, selected := c.Selections[option.ID]; selected && (len(ids) == 0 || slices.Contains(ids, option.ID)) {
			c.Selections[option.ID] = option.CurrentValue
		}
	}
	if len(ids) == 0 && c.SelectedModeID != "" && c.Modes != nil {
		c.SelectedModeID = c.Modes.CurrentModeID
	}
}

func (c *SessionConfig) pruneUnoffered() (pruned bool) {
	selections, modeID := len(c.Selections), c.SelectedModeID
	if len(c.ConfigOptions) > 0 {
		options := c.options()
		maps.DeleteFunc(c.Selections, func(id string, value json.RawMessage) bool {
			return !slices.ContainsFunc(options, func(option configOption) bool {
				return option.ID == id && (option.offers(value) || scalar(option.CurrentValue) == scalar(value))
			})
		})
	}
	if c.Modes != nil && !c.offersMode(c.SelectedModeID) {
		c.SelectedModeID = ""
	}
	return len(c.Selections) != selections || c.SelectedModeID != modeID
}

func (c *SessionConfig) discard(s selection) {
	if s.configID == modeSelection {
		if c.SelectedModeID == s.modeID {
			c.SelectedModeID = ""
		}
		return
	}
	if scalar(c.Selections[s.configID]) == scalar(s.value) {
		delete(c.Selections, s.configID)
	}
}
