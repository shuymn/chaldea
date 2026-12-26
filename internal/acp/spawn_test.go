package acp

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/store"
)

func (f *fixture) ignoreEvents() {
	stopped := make(chan struct{})
	f.t.Cleanup(func() { close(stopped) })
	go func() {
		for {
			select {
			case <-f.events:
			case <-stopped:
				return
			}
		}
	}()
}

func (f *fixture) spawned(parentID string, request SpawnRequest) store.Session {
	f.t.Helper()
	spawned, err := f.Spawn(f.t.Context(), parentID, request)
	if err != nil {
		f.t.Fatal(err)
	}
	session, err := f.Store.Session(f.t.Context(), spawned.SessionID)
	if err != nil {
		f.t.Fatal(err)
	}
	return session
}

func TestSubagentsInheritTheSettingsOfTheirParent(t *testing.T) {
	const modes = `"modes":{"currentModeId":"code","availableModes":[{"id":"ask"},{"id":"code"}]}`
	for _, tt := range []struct {
		name, config string
		selections   map[string]string
		modeID       string
	}{
		{"selected", `{"selections":{"model":"large"},"selectedModeId":"ask",` + modes + `}`, map[string]string{"model": "large"}, "ask"},
		{"current", `{"selections":{},"selectedModeId":"",` + modes + `}`, map[string]string{}, "code"},
		{"current option", `{"configOptions":[{"id":"permissions","category":"mode","currentValue":"plan"}],` + modes + `}`, map[string]string{"permissions": "plan"}, ""},
		{"selected option", `{"configOptions":[{"id":"mode","currentValue":"full"}],"selections":{"mode":"plan"},` + modes + `}`, map[string]string{"mode": "plan"}, ""},
		{"nothing", `{}`, map[string]string{}, ""},
	} {
		var cfg SessionConfig
		if err := json.Unmarshal([]byte(tt.config), &cfg); err != nil {
			t.Fatal(err)
		}
		selections, modeID := cfg.inherited()
		got := map[string]string{}
		for id, value := range selections {
			got[id], _ = scalar(value).(string)
		}
		if len(got) != len(tt.selections) || modeID != tt.modeID {
			t.Errorf("%s: %v in mode %q", tt.name, got, modeID)
		}
		for id, value := range tt.selections {
			if got[id] != value {
				t.Errorf("%s: %s = %q", tt.name, id, got[id])
			}
		}
	}
}

func TestSpawnedSubagentsStartInTheModeOfTheirParent(t *testing.T) {
	f := openSession(t, time.Hour)
	f.ignoreEvents()
	f.Options.Targets["other"] = f.Options.Targets["example"]
	if err := f.Store.Update(t.Context(), func(tx *store.Tx) error {
		_, err := tx.SaveHost(store.Host{Name: "Local", DefaultTarget: "other", DefaultConfig: json.RawMessage(`{"configOptions":{"effort":"high"},"modeId":"ask"}`)})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.SetConfigOption(t.Context(), "model", f.id, "model", text(t, "large")); err != nil {
		t.Fatal(err)
	}
	if err := f.SetMode(t.Context(), "mode", f.id, "code"); err != nil {
		t.Fatal(err)
	}
	expect := func(target, optionID, value, modeID string) {
		t.Helper()
		child := f.spawned(f.id, SpawnRequest{Prompt: "hello", Target: target, Wait: true})
		var cfg SessionConfig
		if err := json.Unmarshal(child.Config, &cfg); err != nil {
			t.Fatal(err)
		}
		if len(cfg.Selections) != 1 || scalar(cfg.Selections[optionID]) != value || cfg.SelectedModeID != modeID || cfg.Modes.CurrentModeID != modeID {
			t.Errorf("%q = %s", target, child.Config)
		}
	}
	expect("", "model", "large", "code")
	expect("example", "model", "large", "code")
	expect("other", "effort", "high", "ask")
}

func TestSubagentNestingIsBounded(t *testing.T) {
	f := openSession(t, time.Hour)
	f.ignoreEvents()
	if err := f.Create(t.Context(), "side", NewSession{ID: "side", ParentID: f.id, Kind: store.KindSide, Target: "example", Cwd: f.dataDir}); err != nil {
		t.Fatal(err)
	}
	parent := "side"
	for range maxSubagentDepth {
		parent = f.spawned(parent, SpawnRequest{Prompt: "hello", Wait: true}).ID
	}
	if _, err := f.Spawn(t.Context(), parent, SpawnRequest{Prompt: "hello"}); !errors.Is(err, ErrInvalid) {
		t.Errorf("spawning below the last level = %v", err)
	}
	if err := f.Store.Update(t.Context(), func(tx *store.Tx) error {
		for id, parentID := range map[string]string{"loop-a": "loop-b", "loop-b": "loop-a"} {
			if _, err := tx.CreateSession(store.Session{ID: id, ParentID: parentID, Kind: store.KindSide, Target: "example", Status: store.StatusIdle, Lifecycle: store.LifecycleActive, Config: json.RawMessage(`{}`)}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.Spawn(t.Context(), "loop-a", SpawnRequest{Prompt: "hello"}); !errors.Is(err, ErrInvalid) {
		t.Errorf("spawning in a cycle = %v", err)
	}
}

func TestStoppingASessionStopsItsSubagents(t *testing.T) {
	f := openSession(t, time.Hour)
	f.ignoreEvents()
	f.prompt("prompt", "wait")
	idle := f.spawned(f.id, SpawnRequest{Prompt: "hello", Wait: true})
	running := []store.Session{f.spawned(f.id, SpawnRequest{Prompt: "wait"}), f.spawned(idle.ID, SpawnRequest{Prompt: "permission"})}
	running = append(running, f.spawned(running[1].ID, SpawnRequest{Prompt: "wait"}))
	if err := f.Create(t.Context(), "bystander", NewSession{ID: "bystander", Kind: store.KindMain, Target: "example", Cwd: f.dataDir}); err != nil {
		t.Fatal(err)
	}
	if err := f.Prompt(t.Context(), "bystand", "bystander", store.TextPrompt("wait")); err != nil {
		t.Fatal(err)
	}
	if err := f.Cancel(t.Context(), "cancel", f.id); err != nil {
		t.Fatal(err)
	}
	status := func(id string) store.Status {
		session, err := f.Store.Session(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		return session.Status
	}
	for _, session := range running {
		f.eventually("stopping a subagent", func() bool { return status(session.ID) == store.StatusIdle })
	}
	if got := status("bystander"); got != store.StatusWorking {
		t.Errorf("an unrelated session is %s", got)
	}
	background := f.spawned(f.id, SpawnRequest{Prompt: "wait"})
	if err := f.Cancel(t.Context(), "idle", f.id); err != nil {
		t.Fatal(err)
	}
	f.eventually("stopping a subagent of an idle session", func() bool { return status(background.ID) == store.StatusIdle })
}

func TestAStoppedCallStopsTheSubagentItStarted(t *testing.T) {
	f := openSession(t, time.Hour)
	ctx, stop := context.WithCancelCause(t.Context())
	failed := make(chan error, 1)
	go func() {
		_, err := f.Spawn(ctx, f.id, SpawnRequest{Prompt: "wait", Wait: true})
		failed <- err
	}()
	f.until(store.SessionCreated)
	stop(ErrTurnStopped)
	f.untilCancelled()
	if err := <-failed; !errors.Is(err, ErrTurnStopped) {
		t.Errorf("spawn = %v", err)
	}
}
