package acp

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/store"
)

func text(t *testing.T, value string) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

type configurable struct {
	choose  func(id, value string)
	current func() SessionConfig
}

func (f *fixture) draft() configurable {
	cfg := SessionConfig{Selections: map[string]json.RawMessage{}}
	return configurable{
		choose: func(id, value string) {
			f.t.Helper()
			cfg.Selections[id] = text(f.t, value)
			info, err := f.Probe(f.t.Context(), "", "example", cfg.Selections)
			if err != nil {
				f.t.Fatal(err)
			}
			cfg.project(info.projection)
			cfg.pruneUnoffered()
		},
		current: func() SessionConfig { return cfg },
	}
}

func (f *fixture) session() configurable {
	requests := 0
	return configurable{
		choose: func(id, value string) {
			f.t.Helper()
			requests++
			if err := f.SetConfigOption(f.t.Context(), fmt.Sprintf("%s-%d", id, requests), f.id, id, text(f.t, value)); err != nil {
				f.t.Fatal(err)
			}
		},
		current: func() SessionConfig {
			f.t.Helper()
			_, cfg, err := f.conversation(f.id).settings(f.t.Context())
			if err != nil {
				f.t.Fatal(err)
			}
			return cfg
		},
	}
}

func (f *fixture) reopened(env ...string) *fixture {
	f.t.Helper()
	f.Close()
	if err := f.Store.Close(); err != nil {
		f.t.Fatal(err)
	}
	next := openManager(f.t, f.dataDir, env...)
	next.id = f.id
	return next
}

func TestSwitchingModelsDropsUnofferedEffortInEveryState(t *testing.T) {
	for _, tt := range []struct {
		state string
		open  func(*testing.T) (*fixture, configurable)
		live  bool
	}{
		{"draft_probe", func(t *testing.T) (*fixture, configurable) {
			f := openManager(t, t.TempDir())
			return f, f.draft()
		}, false},
		{"connected_session", func(t *testing.T) (*fixture, configurable) {
			f := openSession(t, time.Hour)
			return f, f.session()
		}, true},
		{"disconnected_session", func(t *testing.T) (*fixture, configurable) {
			f := openSession(t, time.Hour).reopened()
			return f, f.session()
		}, false},
	} {
		t.Run(tt.state, func(t *testing.T) {
			f, subject := tt.open(t)
			settled := func(values map[string]string, efforts []string, selections map[string]string) {
				t.Helper()
				var got string
				for deadline := time.Now().Add(waitTimeout); ; time.Sleep(time.Millisecond) {
					cfg := subject.current()
					currentValues, offered := f.offered(newTargetInfo(example, projection{ConfigOptions: cfg.ConfigOptions}))
					chosen := map[string]string{}
					for id, value := range cfg.Selections {
						chosen[id], _ = scalar(value).(string)
					}
					if maps.Equal(currentValues, values) && slices.Equal(offered, efforts) && maps.Equal(chosen, selections) {
						return
					}
					got = fmt.Sprintf("%v offering %v with %v selected", currentValues, offered, chosen)
					if time.Now().After(deadline) {
						t.Fatalf("got %s, want %v offering %v with %v selected", got, values, efforts, selections)
					}
				}
			}

			subject.choose("model", "small")
			subject.choose("effort", "persistent")
			settled(
				map[string]string{"model": "small", "effort": "persistent"},
				[]string{"medium", "high", "persistent"},
				map[string]string{"model": "small", "effort": "persistent"},
			)
			subject.choose("model", "large")
			settled(
				map[string]string{"model": "large", "effort": "medium"},
				[]string{"medium", "high"},
				map[string]string{"model": "large"},
			)
			if f.id != "" && (f.conversation(f.id).connected() != nil) != tt.live {
				t.Errorf("connected = %t", !tt.live)
			}
		})
	}
}

func TestUnofferedSelectionsArePruned(t *testing.T) {
	options := []json.RawMessage{
		json.RawMessage(`{"id":"model","type":"select","options":[{"group":"fast","name":"Fast","options":[{"value":"small","name":"Small"}]},{"group":"slow","name":"Slow","options":[{"value":"large","name":"Large"}]}]}`),
		json.RawMessage(`{"id":"effort","type":"select","options":[{"value":"medium","name":"Medium"}]}`),
		json.RawMessage(`{"id":"search","type":"boolean","currentValue":false}`),
	}
	modes := &Modes{CurrentModeID: "ask", AvailableModes: json.RawMessage(`[{"id":"ask"},{"id":"code"}]`)}
	for _, tt := range []struct {
		name       string
		config     SessionConfig
		selections map[string]string
		modeID     string
	}{
		{"offered", SessionConfig{ConfigOptions: options, Modes: modes, SelectedModeID: "code"}, map[string]string{"model": `"large"`, "effort": `"medium"`, "search": `true`}, "code"},
		{"unoffered", SessionConfig{ConfigOptions: options, Modes: modes, SelectedModeID: "plan"}, map[string]string{}, ""},
		{"unknown options", SessionConfig{SelectedModeID: "plan"}, map[string]string{"model": `"fast"`, "effort": `true`, "search": `"true"`, "missing": `"x"`}, "plan"},
	} {
		cfg := tt.config
		cfg.Selections = map[string]json.RawMessage{}
		requested := tt.selections
		if len(requested) == 0 {
			requested = map[string]string{"model": `"fast"`, "effort": `true`, "search": `"true"`, "missing": `"x"`}
		}
		for id, value := range requested {
			cfg.Selections[id] = json.RawMessage(value)
		}
		cfg.pruneUnoffered()
		kept := map[string]string{}
		for id, value := range cfg.Selections {
			kept[id] = string(value)
		}
		if !maps.Equal(kept, tt.selections) || cfg.SelectedModeID != tt.modeID {
			t.Errorf("%s: kept %v and mode %q, want %v and %q", tt.name, kept, cfg.SelectedModeID, tt.selections, tt.modeID)
		}
	}
}

func TestProjectionsSurviveRestart(t *testing.T) {
	first := openManager(t, t.TempDir())
	large := map[string]string{"model": "large"}
	wantBaseline, _ := first.probe(nil)
	wantLarge, wantEfforts := first.probe(large)
	opened := first.received("session/new")

	second := first.reopened()
	if values, _ := second.offered(second.Targets()[0]); !maps.Equal(values, wantBaseline) {
		t.Errorf("baseline = %v, want %v", values, wantBaseline)
	}
	if values, efforts := second.probe(large); !maps.Equal(values, wantLarge) || !slices.Equal(efforts, wantEfforts) {
		t.Errorf("large = %v offering %v, want %v offering %v", values, efforts, wantLarge, wantEfforts)
	}
	if got := second.received("session/new"); got != opened {
		t.Errorf("cached projections opened %d more sessions", got-opened)
	}
}

func TestChangedBaselineDiscardsConfiguredProjections(t *testing.T) {
	f := openManager(t, t.TempDir())
	large := map[string]json.RawMessage{"model": text(t, "large")}
	key, err := selectionsKey(large)
	if err != nil {
		t.Fatal(err)
	}
	old, err := f.Probe(t.Context(), "", "example", nil)
	if err != nil {
		t.Fatal(err)
	}
	configured, err := f.Probe(t.Context(), "", "example", large)
	if err != nil {
		t.Fatal(err)
	}
	f.until(store.TargetUpdated)

	upgraded := projection{ConfigOptions: old.ConfigOptions[:2], Modes: old.Modes}
	for range 2 {
		if err := f.rememberBaseline(example, upgraded); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.rememberConfigured(example, old.projection, key, configured.projection); err != nil {
		t.Fatal(err)
	}
	f.until(store.TargetUpdated)
	if len(f.events) != 0 {
		t.Errorf("an unchanged baseline was announced: %+v", <-f.events)
	}
	if _, ok := f.cached(example, key); ok {
		t.Error("a projection of the previous baseline is still cached")
	}
	rows, err := f.Store.TargetProjections(t.Context())
	if err != nil || len(rows) != 1 || rows[0].SelectionsKey != baselineKey {
		t.Errorf("stored = %+v, %v", rows, err)
	}
}

func TestWarmSkipsKnownTargets(t *testing.T) {
	first := openManager(t, t.TempDir())
	if targets := first.Targets(); len(targets[0].ConfigOptions) != 0 {
		t.Errorf("targets = %+v", targets)
	}
	first.Warm()
	updated := first.until(store.TargetUpdated)
	var info TargetInfo
	decode(t, updated, &info)
	if values, _ := first.offered(info); updated.SessionID != "" || updated.InHandoff || info.ID != "example" || values["model"] != "small" {
		t.Errorf("updated = %+v", updated)
	}

	second := first.reopened()
	second.Warm()
	second.probe(map[string]string{"model": "large"})
	if opened := second.received("session/new"); opened != 2 {
		t.Errorf("warming a known target opened %d sessions", opened)
	}
	if len(second.events) != 0 {
		t.Errorf("an unchanged baseline was announced: %+v", <-second.events)
	}
}

func TestIdleProbeIsReapedWhileItsProjectionsStayCached(t *testing.T) {
	f := openManager(t, t.TempDir())
	large, high := map[string]string{"model": "large"}, map[string]string{"effort": "high"}
	f.probe(large)
	f.pid = f.probes[example].agent.pid
	f.probeIdleTTL = time.Millisecond
	f.probe(high)
	f.eventually("reaping the idle probe", f.exited)

	for _, selections := range []map[string]string{nil, large, high} {
		f.probe(selections)
	}
	if opened := f.received("session/new"); opened != 1 {
		t.Errorf("opened %d probe sessions", opened)
	}
	f.probe(map[string]string{"model": "large", "effort": "high"})
	if opened := f.received("session/new"); opened != 2 {
		t.Errorf("opened %d probe sessions after another selection", opened)
	}
}
