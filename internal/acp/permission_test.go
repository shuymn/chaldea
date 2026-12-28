package acp

import (
	"encoding/json"
	"errors"
	"testing"
)

func TestModesAreRankedByWhatTheyPermit(t *testing.T) {
	for rank, ids := range [][]string{
		rankPlan:        {"plan", "Plan", "dontAsk"},
		rankSupervised:  {"default", "ask", "manual", "strict", "read-only", "Read Only", "read_only"},
		rankAcceptEdits: {"acceptEdits", "accept-edits", "autoEdit", "edit"},
		rankAuto:        {"auto", "workspace-write", "agent", "code"},
		rankFullAccess:  {"full", "full-access", "agent-full", "agent-full-access", "bypassPermissions", "yolo", "always-proceed", "turbo"},
	} {
		for _, id := range ids {
			if got, known := knownRank(id); !known || got != rank {
				t.Errorf("%q ranks %d, %t, want %d", id, got, known, rank)
			}
		}
	}
	for _, id := range []string{"", "architect"} {
		if rank, known := knownRank(id); known || rank != 0 {
			t.Errorf("%q ranks %d, %t", id, rank, known)
		}
	}
}

func parsed[T any](t *testing.T, text string) (value T) {
	t.Helper()
	if err := json.Unmarshal([]byte(text), &value); err != nil {
		t.Fatal(err)
	}
	return value
}

func TestASessionRanksByItsEffectiveMode(t *testing.T) {
	const auto = `{"id":"mode","category":"mode","currentValue":"auto","options":[{"value":"auto"}]}`
	for config, want := range map[string]int{
		`{}`:                               rankSupervised,
		`{"selectedModeId":"architect"}`:   rankSupervised,
		`{"selectedModeId":"acceptEdits"}`: rankAcceptEdits,
		`{"configOptions":[` + auto + `]}`: rankAuto,
		`{"configOptions":[{"id":"collaboration_mode","currentValue":"plan"},` + auto + `]}`:                                               rankPlan,
		`{"configOptions":[{"id":"collaboration_mode","currentValue":"default"},` + auto + `],"selections":{"collaboration_mode":"plan"}}`: rankPlan,
		`{"configOptions":[{"id":"collaboration_mode","currentValue":"plan"},` + auto + `],"selections":{"collaboration_mode":"default"}}`: rankAuto,
		`{"configOptions":[{"id":"collaboration_mode","category":"mode","currentValue":"default"},` + auto + `]}`:                          rankAuto,
	} {
		cfg := parsed[SessionConfig](t, config)
		if got := cfg.rank(); got != want {
			t.Errorf("%s ranks %d, want %d", config, got, want)
		}
	}
}

func offering(t *testing.T, ids ...string) projection {
	t.Helper()
	if len(ids) == 0 {
		return projection{}
	}
	available := []map[string]string{}
	for _, id := range ids {
		available = append(available, map[string]string{"id": id})
	}
	encoded, err := json.Marshal(available)
	if err != nil {
		t.Fatal(err)
	}
	return projection{Modes: &Modes{CurrentModeID: ids[0], AvailableModes: encoded}}
}

func TestConfinementFailsWithoutAPermittedMode(t *testing.T) {
	for name, tt := range map[string]struct {
		parent   string
		offered  []string
		subagent bool
		want     string
		fails    bool
	}{
		"a planned subagent is supervised":             {"plan", []string{"auto", "read-only"}, true, "read-only", false},
		"a planned session is not merely supervised":   {"plan", []string{"auto", "read-only"}, false, "", true},
		"a planned session plans":                      {"plan", []string{"auto", "plan"}, false, "plan", false},
		"a planned session needs a mode":               {"plan", nil, false, "", true},
		"a planned subagent needs no mode":             {"plan", nil, true, "", false},
		"a supervised session needs no mode":           {"ask", nil, false, "", false},
		"a supervised subagent cannot only write":      {"ask", []string{"auto", "full-access"}, true, "", true},
		"an unknown mode is not trusted":               {"ask", []string{"architect"}, false, "", true},
		"an unknown mode is replaced by a known one":   {"auto", []string{"architect", "code"}, false, "code", false},
		"a session with full access is not restricted": {"full-access", []string{"architect"}, false, "", false},
	} {
		t.Run(name, func(t *testing.T) {
			f := openManager(t, t.TempDir())
			f.cache(example, baselineKey, offering(t, tt.offered...))
			parent, child := newSessionConfig(nil, tt.parent), NewSession{Target: "example"}
			err := f.confine(t.Context(), &parent, &child, tt.subagent)
			if errors.Is(err, ErrInvalid) != tt.fails || !tt.fails && (err != nil || child.ModeID != tt.want) {
				t.Errorf("confined to %q, %v", child.ModeID, err)
			}
		})
	}
}

func TestAPlanningParentCollaboratesInPlan(t *testing.T) {
	for _, category := range []string{"mode", "other"} {
		raw := parsed[projection](t, `{"configOptions":[
			{"id":"collaboration_mode","category":"`+category+`","currentValue":"default","options":[{"value":"default","name":"Default"},{"value":"plan","name":"Plan"}]},
			{"id":"mode","category":"mode","currentValue":"auto","options":[{"value":"read-only","name":"Read Only"},{"value":"auto","name":"Auto"},{"value":"full-access","name":"Full Access"}]}]}`)
		f := openManager(t, t.TempDir())
		f.cache(example, baselineKey, raw)
		for _, subagent := range []bool{true, false} {
			for parentMode, want := range map[string][2]string{
				"plan": {"plan", "read-only"}, "default": {"", "read-only"}, "auto": {"", "auto"},
			} {
				parent, child := newSessionConfig(nil, parentMode), NewSession{Target: "example"}
				if err := f.confine(t.Context(), &parent, &child, subagent); err != nil {
					t.Fatal(err)
				}
				if got := [2]string{stringOf(child.ConfigOptions["collaboration_mode"]), stringOf(child.ConfigOptions["mode"])}; got != want {
					t.Errorf("%s = %q, want %q", parentMode, got, want)
				}
			}
		}

		offered := newTargetInfo(example, raw)
		planned := NewSession{Target: "example", ConfigOptions: map[string]json.RawMessage{"mode": text(t, "auto")}}
		if err := planned.selectMode(offered, "Plan", rankAuto); err != nil {
			t.Fatal(err)
		}
		if got := [2]string{stringOf(planned.ConfigOptions["collaboration_mode"]), stringOf(planned.ConfigOptions["mode"])}; got != [2]string{"plan", "read-only"} {
			t.Errorf("selected plan = %q", got)
		}
		if err := planned.selectMode(offered, "auto", rankAuto); err != nil {
			t.Fatal(err)
		}
		if got := [2]string{stringOf(planned.ConfigOptions["collaboration_mode"]), stringOf(planned.ConfigOptions["mode"])}; got != [2]string{"default", "auto"} {
			t.Errorf("left plan = %q", got)
		}
		if err := planned.selectMode(offered, "read-only", rankPlan); !errors.Is(err, ErrInvalid) {
			t.Errorf("plan caller selecting read-only = %v", err)
		}
	}
}
