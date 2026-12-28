package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/hostrunner/sshtest"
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

func (f *fixture) state(key targetKey) (verified, revalidating bool, retryAfter time.Time) {
	f.t.Helper()
	p, err := f.Manager.probe(key)
	if err != nil {
		f.t.Fatal(err)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.verified, p.revalidating, p.retryAfter
}

func (f *fixture) revalidated(key targetKey) {
	f.t.Helper()
	f.eventually("revalidating the target", func() bool {
		verified, revalidating, _ := f.state(key)
		return verified && !revalidating
	})
}

func (f *fixture) cachedSelections(key targetKey, selections map[string]string) bool {
	f.t.Helper()
	encoded := map[string]json.RawMessage{}
	for id, value := range selections {
		encoded[id] = text(f.t, value)
	}
	selected, err := selectionsKey(encoded)
	if err != nil {
		f.t.Fatal(err)
	}
	_, ok := f.cached(key, selected)
	return ok
}

func TestWarmRevalidatesKnownTargets(t *testing.T) {
	large := map[string]string{"model": "large"}
	for _, tt := range []struct {
		name    string
		updated []string
		changed bool
	}{
		{"unchanged", []string{acptest.InitialModeEnv, "default"}, false},
		{"gains full access", antigravityIn("default"), true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			first := openManager(t, t.TempDir(), acptest.InitialModeEnv, "default")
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
			first.probe(large)
			opened := first.received("initialize")

			second := first.reopened(tt.updated...)
			if !second.cachedSelections(example, large) {
				t.Fatal("the configured projection was not hydrated")
			}
			second.Warm()
			second.revalidated(example)
			if got := second.received("initialize"); got != opened+1 {
				t.Errorf("revalidating started %d agents", got-opened)
			}
			if kept := second.cachedSelections(example, large); kept == tt.changed {
				t.Errorf("configured projection kept = %t", kept)
			}
			if !tt.changed {
				if len(second.events) != 0 {
					t.Errorf("an unchanged baseline was announced: %+v", <-second.events)
				}
				return
			}
			var refreshed TargetInfo
			decode(t, second.until(store.TargetUpdated), &refreshed)
			if !refreshed.offersMode(isFullAccessMode) || !second.Targets()[0].offersMode(isFullAccessMode) {
				t.Errorf("refreshed = %+v", refreshed)
			}
		})
	}
}

const remoteHost = "devbox"

func (f *fixture) reaches(ssh *sshtest.SSH, address string) {
	f.Runner = hostrunner.New(hostrunner.Options{
		DataDir: f.dataDir, SSHBinary: ssh.Binary,
		Hosts: func(_ context.Context, id string) (store.Host, error) {
			return store.Host{ID: id, Name: id, Address: address, ScratchDir: ".chaldea/scratch"}, nil
		},
	})
}

func (f *fixture) remoteModel() string {
	f.t.Helper()
	info, err := f.Probe(f.t.Context(), remoteHost, "example", nil)
	if err != nil {
		f.t.Fatal(err)
	}
	values, _ := f.offered(info)
	return values["model"]
}

func TestRemoteTargetsRevalidateOnceConsulted(t *testing.T) {
	remote := targetKey{remoteHost, "example"}
	ssh := sshtest.Install(t)
	first := openManager(t, t.TempDir())
	first.reaches(ssh, sshtest.Address)
	if model := first.remoteModel(); model != "small" {
		t.Fatalf("model = %q", model)
	}
	calls := len(ssh.Calls())

	second := first.reopened(acptest.ModelEnv, "large")
	second.reaches(ssh, sshtest.Address)
	second.Warm()
	second.revalidated(example)
	if got := len(ssh.Calls()); got != calls {
		t.Errorf("warming made %d calls to the remote host", got-calls)
	}
	second.until(store.TargetUpdated)

	if model := second.remoteModel(); model != "small" {
		t.Errorf("the first answer offered %q instead of the hydrated projection", model)
	}
	var refreshed TargetInfo
	decode(t, second.until(store.TargetUpdated), &refreshed)
	if values, _ := second.offered(refreshed); refreshed.Host != remoteHost || values["model"] != "large" {
		t.Errorf("refreshed = %+v", refreshed)
	}
	second.revalidated(remote)
	calls = len(ssh.Calls())
	if model := second.remoteModel(); model != "large" || len(ssh.Calls()) != calls {
		t.Errorf("a verified target answered %q after %d more calls", model, len(ssh.Calls())-calls)
	}
}

func TestUnreachableTargetsKeepTheirProjections(t *testing.T) {
	remote := targetKey{remoteHost, "example"}
	ssh := sshtest.Install(t)
	first := openManager(t, t.TempDir())
	first.reaches(ssh, sshtest.Address)
	first.remoteModel()

	second := first.reopened(acptest.ModelEnv, "large")
	second.reaches(ssh, sshtest.Unreachable)
	second.Warm()
	second.revalidated(example)
	second.until(store.TargetUpdated)
	second.remoteModel()
	second.eventually("failing to reach the host", func() bool {
		verified, revalidating, retryAfter := second.state(remote)
		return !verified && !revalidating && time.Now().Before(retryAfter)
	})
	calls := len(ssh.Calls())
	for range 3 {
		if model := second.remoteModel(); model != "small" {
			t.Errorf("model = %q", model)
		}
		if _, revalidating, _ := second.state(remote); revalidating {
			t.Error("the target was revalidated during its cooldown")
		}
	}
	if got := len(ssh.Calls()); got != calls {
		t.Errorf("the cooldown made %d calls", got-calls)
	}
	if len(second.events) != 0 {
		t.Errorf("a failed revalidation was announced: %+v", <-second.events)
	}

	second.reaches(ssh, sshtest.Address)
	p := second.probes[remote]
	p.mu.Lock()
	p.retryAfter = time.Now()
	p.mu.Unlock()
	second.remoteModel()
	second.revalidated(remote)
	if model := second.remoteModel(); model != "large" {
		t.Errorf("the recovered host offers %q", model)
	}
}

func TestDisconnectedSessionsAcceptNewlyOfferedModes(t *testing.T) {
	for _, tt := range []struct {
		name   string
		choose func(f *fixture, requestID, mode string) error
	}{
		{"mode", func(f *fixture, requestID, mode string) error {
			return f.SetMode(f.t.Context(), requestID, f.id, mode)
		}},
		{"option", func(f *fixture, requestID, mode string) error {
			return f.SetConfigOption(f.t.Context(), requestID, f.id, "mode", text(f.t, mode))
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f := openSession(t, time.Hour).reopened(antigravityIn("default")...)
			f.Warm()
			f.revalidated(example)
			if cfg := f.configured(f.id); cfg.offersMode(fullAccessMode) || cfg.offersOption("mode") {
				t.Fatalf("the stored settings are already fresh: %+v", cfg)
			}
			if err := tt.choose(f, "full", fullAccessMode); err != nil {
				t.Fatal(err)
			}
			f.settlesIn(fullAccessMode)
			if err := tt.choose(f, "plan", "plan"); err != nil {
				t.Fatal(err)
			}
			f.settlesIn("plan")
			if err := f.SetMode(t.Context(), "missing mode", f.id, "missing"); !errors.Is(err, ErrInvalid) {
				t.Errorf("missing mode: %v", err)
			}
			if err := f.SetConfigOption(t.Context(), "missing option", f.id, "missing", text(t, "x")); !errors.Is(err, ErrInvalid) {
				t.Errorf("missing option: %v", err)
			}
			if err := f.ForgetHost(store.LocalHost.ID); err != nil {
				t.Fatal(err)
			}
			if err := f.SetMode(t.Context(), "uncached missing mode", f.id, "missing"); !errors.Is(err, ErrInvalid) {
				t.Errorf("uncached missing mode: %v", err)
			}
			if err := f.SetConfigOption(t.Context(), "uncached missing option", f.id, "missing", text(t, "x")); !errors.Is(err, ErrInvalid) {
				t.Errorf("uncached missing option: %v", err)
			}
			if f.conversation(f.id).connected() != nil {
				t.Error("choosing a mode connected the session")
			}
		})
	}
}

func TestDisconnectedSessionsPruneModesTheTargetWithdrew(t *testing.T) {
	f := openSession(t, time.Hour).reopened(acptest.InitialModeEnv, "default")
	f.Warm()
	f.revalidated(example)
	if err := f.SetMode(t.Context(), "code", f.id, "code"); err != nil {
		t.Fatal(err)
	}
	f.settlesIn("default")
	if cfg := f.configured(f.id); cfg.SelectedModeID != "" {
		t.Errorf("selected mode = %q", cfg.SelectedModeID)
	}
}

func TestConnectedSessionsRejectModesTheirAgentDoesNotOffer(t *testing.T) {
	f := openSession(t, time.Hour)
	baseline := projection{
		ConfigOptions: []json.RawMessage{json.RawMessage(`{"id":"extra","type":"boolean","currentValue":false}`)},
		Modes:         &Modes{CurrentModeID: "ask", AvailableModes: json.RawMessage(`[{"id":"ask"},{"id":"plan"}]`)},
	}
	if err := f.rememberBaseline(example, baseline); err != nil {
		t.Fatal(err)
	}
	if err := f.SetMode(t.Context(), "plan", f.id, "plan"); !errors.Is(err, ErrInvalid) {
		t.Errorf("mode: %v", err)
	}
	if err := f.SetConfigOption(t.Context(), "extra", f.id, "extra", json.RawMessage(`true`)); !errors.Is(err, ErrInvalid) {
		t.Errorf("option: %v", err)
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
