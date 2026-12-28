package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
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
		{"collaboration option", `{"configOptions":[{"id":"collaboration_mode","category":"other","currentValue":"plan"}],` + modes + `}`, map[string]string{"collaboration_mode": "plan"}, "code"},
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

func (f *fixture) saveDefaults(defaults string) {
	f.t.Helper()
	f.Options.Targets["other"] = f.Options.Targets["example"]
	if err := f.Store.Update(f.t.Context(), func(tx *store.Tx) error {
		_, err := tx.SaveHost(store.Host{Name: "Local", DefaultTarget: "example", DefaultConfig: json.RawMessage(defaults)})
		return err
	}); err != nil {
		f.t.Fatal(err)
	}
}

func chosen(t *testing.T, session store.Session) string {
	t.Helper()
	var cfg SessionConfig
	if err := json.Unmarshal(session.Config, &cfg); err != nil {
		t.Fatal(err)
	}
	selections, err := json.Marshal(cfg.Selections)
	if err != nil {
		t.Fatal(err)
	}
	return string(selections) + " " + cfg.SelectedModeID
}

func TestSpawnedSubagentsUseTheChosenModelAndEffort(t *testing.T) {
	f := openSession(t, time.Hour)
	f.ignoreEvents()
	f.saveDefaults(`{"targets":{"example":{"modeId":"code"},"other":{"configOptions":{"model":"large","effort":"high"},"modeId":"ask"}}}`)
	for _, tt := range []struct {
		request SpawnRequest
		want    string
	}{
		{SpawnRequest{}, `{} ask`},
		{SpawnRequest{Target: "other"}, `{"effort":"high","model":"large"} ask`},
		{SpawnRequest{Target: "other", Model: "small"}, `{"model":"small"} ask`},
		{SpawnRequest{Target: "other", Model: " SMALL ", Effort: "Persistent"}, `{"effort":"persistent","model":"small"} ask`},
		{SpawnRequest{Target: "other", Effort: "medium"}, `{"effort":"medium","model":"large"} ask`},
		{SpawnRequest{Model: "large", Effort: "high"}, `{"effort":"high","model":"large"} ask`},
	} {
		tt.request.Prompt, tt.request.Wait = "hello", true
		if got := chosen(t, f.spawned(f.id, tt.request)); got != tt.want {
			t.Errorf("%+v = %s, want %s", tt.request, got, tt.want)
		}
	}
	for _, tt := range []struct {
		request SpawnRequest
		want    string
	}{
		{SpawnRequest{Model: "huge"}, `model "huge" is not offered; available: small, large`},
		{SpawnRequest{Model: "l"}, `model "l" matches several choices: small, large`},
		{SpawnRequest{Model: "large", Effort: "persistent"}, `effort "persistent" is not offered; available: medium, high`},
		{SpawnRequest{Target: "missing"}, `enabled targets: example, other`},
	} {
		tt.request.Prompt = "hello"
		if _, err := f.Spawn(t.Context(), f.id, tt.request); !errors.Is(err, ErrInvalid) || !strings.HasSuffix(err.Error(), tt.want) {
			t.Errorf("%+v = %v", tt.request, err)
		}
	}
}

func TestModelsAreFoundByTheirNames(t *testing.T) {
	models := projection{ConfigOptions: []json.RawMessage{
		json.RawMessage(`{"id":"pick","category":"model","options":[{"value":"default","name":"Default"},{"options":[{"value":"model-a[1m]","name":"Opus 5.6 (1M)"},{"value":"model-b","name":"Sonnet 5.5"}]},{"value":"gpt-6.2-sol","name":"6.2 Sol"},{"value":"gpt-6.3-astra","name":"6.3 Astra"},{"value":"m-helium","name":"Helium Pro"}]}`),
	}}
	for wanted, want := range map[string]string{
		"model-b": "model-b", "MODEL-B": "model-b", "Opus 5.6": "model-a[1m]", "opus": "model-a[1m]",
		"6.2 Sol": "gpt-6.2-sol", "astra 6.3": "gpt-6.3-astra", "Helium": "m-helium", "Default": "default",
		"gpt": "", "Opus 5.5": "", "5": "",
	} {
		child := &NewSession{Target: "example"}
		err := child.selectOffered(newTargetInfo(example, models), "model", wanted, configOption.isModel, mentions)
		if got := stringOf(child.ConfigOptions["pick"]); got != want || (err == nil) != (want != "") {
			t.Errorf("%q = %q, %v", wanted, got, err)
		}
	}
	child := &NewSession{Target: "example"}
	if err := child.selectOffered(newTargetInfo(example, models), "effort", "high", configOption.isEffort); !errors.Is(err, ErrInvalid) {
		t.Errorf("an effort without a choice = %v", err)
	}
}

func TestAnotherTargetDoesNotEscalateItsParent(t *testing.T) {
	const (
		modes  = `{"modes":{"currentModeId":"default","availableModes":[{"id":"default"},{"id":"acceptEdits"},{"id":"plan"},{"id":"bypassPermissions"}]}}`
		option = `{"configOptions":[{"id":"mode","category":"mode","currentValue":"%s","options":[{"value":"read-only"},{"value":"auto"},{"value":"full-access"}]}]}`
	)
	for _, tt := range []struct {
		parent, offered, defaults, want string
	}{
		{"ask", modes, `{"modeId":"bypassPermissions"}`, "default"},
		{"plan", modes, `{"modeId":"bypassPermissions"}`, "plan"},
		{"plan", modes, `{"modeId":"default"}`, "plan"},
		{"dontAsk", modes, `{"modeId":"acceptEdits"}`, "plan"},
		{"default", modes, `{"modeId":"plan"}`, "plan"},
		{"default", modes, `{"modeId":"acceptEdits"}`, "default"},
		{"acceptEdits", modes, `{"modeId":"acceptEdits"}`, "acceptEdits"},
		{"acceptEdits", modes, `{"modeId":"bypassPermissions"}`, "acceptEdits"},
		{"acceptEdits", modes, `{"modeId":"default"}`, "default"},
		{"accept-edits", modes, `{"modeId":"bypassPermissions"}`, "acceptEdits"},
		{"acceptEdits", fmt.Sprintf(option, "auto"), `{}`, "read-only"},
		{"acceptEdits", fmt.Sprintf(option, "read-only"), `{"configOptions":{"mode":"full-access"}}`, "read-only"},
		{"acceptEdits", `{"modes":{"currentModeId":"workspace-write","availableModes":[{"id":"workspace-write"},{"id":"ask"}]}}`, `{}`, "ask"},
		{"auto", modes, `{"modeId":"bypassPermissions"}`, "acceptEdits"},
		{"workspace-write", modes, `{"modeId":"bypassPermissions"}`, "acceptEdits"},
		{"workspace-write", fmt.Sprintf(option, "full-access"), `{}`, "auto"},
		{"auto", fmt.Sprintf(option, "read-only"), `{"configOptions":{"mode":"full-access"}}`, "auto"},
		{"bypassPermissions", fmt.Sprintf(option, "full-access"), `{}`, "full-access"},
		{"read-only", modes, `{}`, "default"},
		{"unheard-of", modes, `{"modeId":"acceptEdits"}`, "default"},
		{"full-access", modes, `{"modeId":"bypassPermissions"}`, "bypassPermissions"},
		{"code", modes, `{"modeId":"acceptEdits"}`, "acceptEdits"},
		{"plan", fmt.Sprintf(option, "read-only"), `{"configOptions":{"mode":"full-access"}}`, "read-only"},
		{"ask", fmt.Sprintf(option, "full-access"), `{}`, "read-only"},
		{"bypassPermissions", fmt.Sprintf(option, "read-only"), `{"configOptions":{"mode":"full-access"}}`, "full-access"},
	} {
		f := openManager(t, t.TempDir())
		var offered projection
		var defaults Defaults
		if err := errors.Join(json.Unmarshal([]byte(tt.offered), &offered), json.Unmarshal([]byte(tt.defaults), &defaults)); err != nil {
			t.Fatal(err)
		}
		f.cache(example, baselineKey, offered)
		child := NewSession{Target: "example", ConfigOptions: defaults.ConfigOptions, ModeID: defaults.ModeID}
		parent := newSessionConfig(nil, tt.parent)
		if err := f.confine(t.Context(), &parent, &child, true); err != nil {
			t.Fatal(err)
		}
		cfg := newSessionConfig(child.ConfigOptions, child.ModeID)
		cfg.project(offered)
		if got := cfg.mode(); got != tt.want {
			t.Errorf("%s with %s = %q, want %q", tt.parent, tt.defaults, got, tt.want)
		}
	}

	f := openSession(t, time.Hour)
	f.ignoreEvents()
	f.saveDefaults(`{"targets":{"other":{"modeId":"code"}}}`)
	request := SpawnRequest{Prompt: "hello", Target: "other", Wait: true}
	if got := chosen(t, f.spawned(f.id, request)); got != "{} ask" {
		t.Errorf("a restricted parent started %s", got)
	}
	if err := f.SetMode(t.Context(), "mode", f.id, "code"); err != nil {
		t.Fatal(err)
	}
	if got := chosen(t, f.spawned(f.id, request)); got != "{} code" {
		t.Errorf("an unrestricted parent started %s", got)
	}
}

func TestStoredDefaultsBelongToATarget(t *testing.T) {
	for stored, want := range map[string]string{
		`{}`:               `{"targets":{}}`,
		`{"modeId":"ask"}`: `{"targets":{"example":{"modeId":"ask"}}}`,
		`{"configOptions":{"model":"large"},"modeId":"ask"}`:         `{"targets":{"example":{"configOptions":{"model":"large"},"modeId":"ask"}}}`,
		`{"targets":{"other":{"modeId":"code"}},"modeId":"ignored"}`: `{"targets":{"other":{"modeId":"code"}}}`,
	} {
		defaults, err := ParseDefaults(json.RawMessage(stored), "example")
		encoded, encodeErr := json.Marshal(defaults)
		if err := errors.Join(err, encodeErr); err != nil || string(encoded) != want {
			t.Errorf("%s = %s, %v", stored, encoded, err)
		}
	}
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

func TestACallStoppedWhileItsSubagentIsCreatedFails(t *testing.T) {
	for _, wait := range []bool{true, false} {
		t.Run(fmt.Sprintf("wait=%t", wait), func(t *testing.T) {
			f := openSession(t, time.Hour)
			ctx, stop := context.WithCancelCause(t.Context())
			defer stop(nil)
			var child string
			observe := func(event store.Event) {
				if event.Kind == store.SessionCreated {
					child = event.SessionID
					stop(ErrTurnStopped)
				}
			}
			f.observe.Store(&observe)
			if spawned, err := f.Spawn(ctx, f.id, SpawnRequest{Prompt: "wait", Wait: wait}); !errors.Is(err, ErrTurnStopped) || spawned != (Subagent{}) {
				t.Errorf("spawn = %+v, %v", spawned, err)
			}
			f.untilCancelled()
			if session, err := f.Store.Session(t.Context(), child); err != nil || session.Status != store.StatusIdle {
				t.Errorf("subagent = %+v, %v", session, err)
			}
		})
	}
}

func TestACallStoppedBeforeItsSubagentIsCreatedReportsTheCause(t *testing.T) {
	f := openSession(t, time.Hour)
	ctx, stop := context.WithCancelCause(t.Context())
	stop(ErrTurnStopped)
	if _, err := f.Spawn(ctx, f.id, SpawnRequest{Prompt: "wait"}); !errors.Is(err, ErrTurnStopped) {
		t.Errorf("spawn = %v", err)
	}
}
