package acp

import (
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/store"
)

func antigravityIn(mode string) []string {
	return []string{acptest.ProfileEnv, acptest.Antigravity, acptest.InitialModeEnv, mode}
}

func (f *fixture) sentModes() []string {
	f.t.Helper()
	sent := []string{}
	for _, m := range acptest.Journal(f.t, f.journal) {
		var params struct {
			ConfigID string          `json:"configId"`
			Value    json.RawMessage `json:"value"`
			ModeID   string          `json:"modeId"`
		}
		if m.Method != "session/set_config_option" && m.Method != "session/set_mode" {
			continue
		}
		if err := json.Unmarshal(m.Params, &params); err != nil {
			f.t.Fatal(err)
		}
		switch {
		case m.Method == "session/set_mode":
			sent = append(sent, params.ModeID)
		case params.ConfigID == "mode":
			sent = append(sent, stringOf(params.Value))
		}
	}
	return sent
}

func modeOption(options []configOption) configOption {
	index := slices.IndexFunc(options, configOption.selectsMode)
	if index < 0 {
		return configOption{}
	}
	return options[index]
}

func (f *fixture) configured(sessionID string) SessionConfig {
	f.t.Helper()
	_, cfg, err := f.conversation(sessionID).settings(f.t.Context())
	if err != nil {
		f.t.Fatal(err)
	}
	return cfg
}

func (f *fixture) settlesIn(mode string) {
	f.t.Helper()
	c := f.conversation(f.id)
	var cfg SessionConfig
	for deadline := time.Now().Add(waitTimeout); ; time.Sleep(time.Millisecond) {
		c.mu.Lock()
		choosing := c.choosing
		c.mu.Unlock()
		cfg = f.configured(f.id)
		selected, chosen := cfg.Selections["mode"]
		if choosing == 0 && stringOf(modeOption(cfg.options()).CurrentValue) == mode && cfg.Modes.CurrentModeID == mode && cfg.mode() == mode &&
			(!chosen || stringOf(selected) == mode) && (cfg.SelectedModeID == "" || cfg.SelectedModeID == mode) {
			return
		}
		if time.Now().After(deadline) {
			f.t.Fatalf("the session did not settle in %q: %+v with modes %+v", mode, cfg, cfg.Modes)
		}
	}
}

func (f *fixture) chooseMode(mode string) {
	f.t.Helper()
	if err := f.SetConfigOption(f.t.Context(), fmt.Sprintf("%s-%d", mode, time.Now().UnixNano()), f.id, "mode", text(f.t, mode)); err != nil {
		f.t.Fatal(err)
	}
}

func openIn(t *testing.T, mode string, env ...string) *fixture {
	t.Helper()
	f := openManager(t, t.TempDir(), env...)
	f.cancelGrace = time.Hour
	if err := f.Create(t.Context(), "create", NewSession{
		ID: "session", Kind: store.KindMain, Target: "example", Cwd: f.dataDir, ConfigOptions: map[string]json.RawMessage{"mode": text(t, mode)},
	}); err != nil {
		t.Fatal(err)
	}
	f.id = "session"
	if _, err := f.conversation(f.id).connect(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.settlesIn(mode)
	return f
}

func (f *fixture) untilTurnEnds() (events []store.Event) {
	f.t.Helper()
	for {
		event := f.next()
		events = append(events, event)
		if event.Kind == store.TurnCompleted || event.Kind == store.TurnFailed {
			return events
		}
	}
}

func approvedWith(option string) string {
	return `{"outcome":{"outcome":"selected","optionId":"` + option + `"}}`
}

func said(t *testing.T, events []store.Event) string {
	t.Helper()
	var texts []string
	for _, event := range events {
		if event.Kind == store.AgentMessage {
			texts = append(texts, textOf(t, event.Payload).Content.Text)
		}
	}
	return strings.Join(texts, "\n")
}

func (f *fixture) permission() string {
	f.t.Helper()
	var permission struct {
		PermissionID string `json:"permissionId"`
	}
	decode(f.t, f.until(store.PermissionRequested), &permission)
	return permission.PermissionID
}

func TestFullAccessIsAddedOnlyWhereItIsMissing(t *testing.T) {
	const (
		option = `{"id":"mode","category":"mode","type":"select","name":"Mode","_meta":{"kept":true},"currentValue":"auto","options":[{"value":"default","name":"Default","description":"Ask"},{"value":"%s"}]}`
		modes  = `{"currentModeId":"auto","availableModes":[{"id":"default","_meta":{"kept":true}},{"id":"%s"}]}`
	)
	agy, other := capabilities{Meta: json.RawMessage(`{"antigravity":{}}`)}, capabilities{}
	raw := func(options, modes string) projection {
		var p projection
		if err := json.Unmarshal([]byte(`{"configOptions":[`+options+`],"modes":`+modes+`}`), &p); err != nil {
			t.Fatal(err)
		}
		return p
	}
	for _, tt := range []struct {
		name         string
		capabilities capabilities
		projection   projection
		want         bool
	}{
		{"both", agy, raw(fmt.Sprintf(option, "plan"), fmt.Sprintf(modes, "plan")), true},
		{"option only", agy, raw(fmt.Sprintf(option, "plan"), "null"), true},
		{"modes only", agy, raw("", fmt.Sprintf(modes, "plan")), true},
		{"another agent", other, raw(fmt.Sprintf(option, "plan"), fmt.Sprintf(modes, "plan")), false},
		{"no default", agy, raw("", `{"currentModeId":"ask","availableModes":[{"id":"ask"}]}`), false},
		{"boolean", agy, raw(`{"id":"mode","type":"boolean","currentValue":true,"options":[{"value":"default"}]}`, "null"), false},
		{"nothing", agy, projection{}, false},
		{"native in modes", agy, raw(fmt.Sprintf(option, "plan"), fmt.Sprintf(modes, "yolo")), false},
		{"native in option", agy, raw(fmt.Sprintf(option, "Always-Proceed"), fmt.Sprintf(modes, "plan")), false},
	} {
		if got := tt.capabilities.emulatesFullAccess(tt.projection); got != tt.want {
			t.Errorf("%s = %t", tt.name, got)
		}
	}
	for _, native := range []string{"full", "full-access", "fullAccess", "agent-full", "agent_full_access", "bypassPermissions", "yolo", "always-proceed", "turbo"} {
		if agy.emulatesFullAccess(raw(fmt.Sprintf(option, native), "null")) {
			t.Errorf("%q is emulated", native)
		}
	}

	original := raw(fmt.Sprintf(option, "plan"), fmt.Sprintf(modes, "plan"))
	before, err := json.Marshal(original)
	if err != nil {
		t.Fatal(err)
	}
	want := raw(
		`{"id":"mode","category":"mode","type":"select","name":"Mode","_meta":{"kept":true},"currentValue":"auto","options":[{"value":"default","name":"Default","description":"Ask"},{"value":"plan"},{"value":"full-access","name":"Full access","description":"Approve edits and commands without asking."}]}`,
		`{"currentModeId":"auto","availableModes":[{"id":"default","_meta":{"kept":true}},{"id":"plan"},{"id":"full-access","name":"Full access","description":"Approve edits and commands without asking."}]}`,
	)
	offered := original.offeringFullAccess()
	if !offered.equal(want) || !offered.offeringFullAccess().equal(want) {
		t.Errorf("offered = %s with %+v", offered.ConfigOptions, offered.Modes)
	}
	if after, err := json.Marshal(original); err != nil || string(after) != string(before) {
		t.Errorf("the original became %s, %v", after, err)
	}
}

func TestProbesOfferAndProjectFullAccess(t *testing.T) {
	for _, initial := range []string{"default", "auto"} {
		t.Run(initial, func(t *testing.T) {
			f := openManager(t, t.TempDir(), antigravityIn(initial)...)
			probe := func(selections map[string]json.RawMessage, mode string) {
				t.Helper()
				info, err := f.Probe(t.Context(), "", "example", selections)
				if err != nil {
					t.Fatal(err)
				}
				option := modeOption(info.options())
				if !option.offersValue(fullAccessMode) || !slices.Contains(info.Modes.ids(), fullAccessMode) {
					t.Errorf("%s offers %s and %s", selections, option.Choices, info.Modes.AvailableModes)
				}
				if stringOf(option.CurrentValue) != mode || info.Modes.CurrentModeID != mode {
					t.Errorf("%s = %s and %s, want %s", selections, option.CurrentValue, info.Modes.CurrentModeID, mode)
				}
			}
			full := map[string]json.RawMessage{"mode": text(t, fullAccessMode)}
			probe(nil, initial)
			probe(full, fullAccessMode)
			if sent := f.sentModes(); !slices.Equal(sent, []string{"default"}) {
				t.Errorf("sent %v", sent)
			}
			probe(map[string]json.RawMessage{"model": text(t, "large")}, initial)
			probe(map[string]json.RawMessage{"mode": text(t, "plan")}, "plan")
			probe(map[string]json.RawMessage{"mode": text(t, "default")}, "default")
			probe(map[string]json.RawMessage{"mode": text(t, fullAccessMode), "model": text(t, "large")}, fullAccessMode)
			probe(nil, initial)
			opened := f.received("session/new")
			probe(full, fullAccessMode)
			if f.received("session/new") != opened || slices.Contains(f.sentModes(), fullAccessMode) {
				t.Errorf("sent %v", f.sentModes())
			}
		})
	}
}

func TestOtherAgentsKeepTheirOwnModes(t *testing.T) {
	for name, tt := range map[string]struct {
		env  []string
		mode string
	}{
		"another agent":      {[]string{acptest.ProfileEnv, acptest.Claude, acptest.InitialModeEnv, "default"}, "plan"},
		"native full access": {append(antigravityIn("default"), acptest.ExtraModeEnv, "yolo"), "yolo"},
		"native equivalent":  {append(antigravityIn("default"), acptest.ExtraModeEnv, fullAccessMode), fullAccessMode},
	} {
		t.Run(name, func(t *testing.T) {
			f := openIn(t, tt.mode, tt.env...)
			cfg := f.configured(f.id)
			count := 0
			for _, id := range cfg.Modes.ids() {
				if id == fullAccessMode {
					count++
				}
			}
			if offered := tt.mode == fullAccessMode; offered != (count == 1) || modeOption(cfg.options()).offersValue(fullAccessMode) != offered {
				t.Errorf("modes = %s", cfg.Modes.AvailableModes)
			}
			if sent := f.sentModes(); !slices.Equal(sent, []string{tt.mode}) {
				t.Errorf("sent %v", sent)
			}
			f.committed()
			f.prompt("prompt", "permission")
			f.permission()
		})
	}
}

func TestSessionsStartInFullAccess(t *testing.T) {
	for initial, want := range map[string][]string{"default": {}, "auto": {"default"}, "plan": {"default"}} {
		t.Run(initial, func(t *testing.T) {
			f := openIn(t, fullAccessMode, antigravityIn(initial)...)
			if sent := f.sentModes(); !slices.Equal(sent, want) {
				t.Errorf("sent %v, want %v", sent, want)
			}
			baseline := f.Targets()[0]
			if option := modeOption(baseline.options()); stringOf(option.CurrentValue) != initial || baseline.Modes.CurrentModeID != initial || !option.offersValue(fullAccessMode) {
				t.Errorf("baseline = %s with %+v", baseline.ConfigOptions, baseline.Modes)
			}
		})
	}
}

func TestSideChatsKeepFullAccess(t *testing.T) {
	f := openIn(t, fullAccessMode, antigravityIn("auto")...)
	f.converse(f.id, "hello")
	side := f.sideChat("example")
	f.converse(side, "hello")
	cfg := f.configured(side)
	if cfg.mode() != fullAccessMode || cfg.Modes.CurrentModeID != fullAccessMode || stringOf(modeOption(cfg.options()).CurrentValue) != fullAccessMode || f.received(forkMethod) != 1 {
		t.Errorf("side = %+v", cfg)
	}
	if sent := f.sentModes(); !slices.Equal(sent, []string{"default", "default"}) {
		t.Errorf("sent %v", sent)
	}
}

func TestSwitchingInAndOutOfFullAccess(t *testing.T) {
	env := antigravityIn("default")
	for _, connected := range []bool{true, false} {
		t.Run(fmt.Sprintf("connected=%t", connected), func(t *testing.T) {
			f := openIn(t, "default", env...)
			if !connected {
				f = f.reopened(env...)
			}
			f.ignoreEvents()
			for _, mode := range []string{fullAccessMode, "default", "plan", fullAccessMode} {
				f.chooseMode(mode)
				f.settlesIn(mode)
			}
			if err := f.SetConfigOption(t.Context(), "model", f.id, "model", text(t, "large")); err != nil {
				t.Fatal(err)
			}
			f.settlesIn(fullAccessMode)
			if cfg := f.configured(f.id); cfg.model() != "large" {
				t.Errorf("model = %q", cfg.model())
			}
			sent := f.sentModes()
			if slices.Contains(sent, fullAccessMode) || connected && !slices.Equal(sent, []string{"default", "default", "plan", "default"}) {
				t.Errorf("sent %v", sent)
			}
			if (f.conversation(f.id).connected() != nil) != connected {
				t.Errorf("connected = %t", !connected)
			}
		})
	}
}

func TestBothModeSettingsAgree(t *testing.T) {
	f := openIn(t, "plan", antigravityIn("default")...)
	f.ignoreEvents()
	if err := f.SetMode(t.Context(), "full", f.id, fullAccessMode); err != nil {
		t.Fatal(err)
	}
	f.settlesIn(fullAccessMode)
	if cfg := f.configured(f.id); cfg.SelectedModeID != fullAccessMode || cfg.Selections["mode"] != nil {
		t.Errorf("selected %q and %s", cfg.SelectedModeID, cfg.Selections)
	}
	f.chooseMode("default")
	if cfg := f.configured(f.id); cfg.SelectedModeID != "" || cfg.mode() != "default" {
		t.Errorf("selected %q and %s", cfg.SelectedModeID, cfg.Selections)
	}
	f.settlesIn("default")
	if sent := f.sentModes(); !slices.Equal(sent, []string{"plan", "default", "default"}) {
		t.Errorf("sent %v", sent)
	}
}

func TestResumedSessionsKeepFullAccess(t *testing.T) {
	for initial, want := range map[string]int{"default": 0, "auto": 1} {
		t.Run(initial, func(t *testing.T) {
			first := openIn(t, fullAccessMode, antigravityIn(initial)...)
			f := first.reopened(antigravityIn(initial)...)
			before := len(f.sentModes())
			f.prompt("prompt", "permission")
			events := f.untilTurnEnds()
			if kinds := count(events); kinds[store.PermissionRequested] != 0 || said(t, events) != approvedWith("allow") {
				t.Errorf("said %q in %v", said(t, events), kinds)
			}
			f.settlesIn(fullAccessMode)
			if f.received(resumeMethod) != 1 || len(f.sentModes())-before != want {
				t.Errorf("sent %v", f.sentModes()[before:])
			}
		})
	}
}

func TestModeUpdatesFromTheAgent(t *testing.T) {
	optionUpdate := func(mode string) string {
		return `{"sessionUpdate":"config_option_update","configOptions":[{"id":"mode","category":"mode","type":"select","currentValue":"` + mode + `","options":[{"value":"default"},{"value":"auto"},{"value":"plan"}]}]}`
	}
	modeUpdate := func(mode string) string {
		return `{"sessionUpdate":"current_mode_update","currentModeId":"` + mode + `"}`
	}
	for name, update := range map[string]func(string) string{"config_option_update": optionUpdate, "current_mode_update": modeUpdate} {
		for _, viaMode := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s viaMode=%t", name, viaMode), func(t *testing.T) {
				f := openIn(t, "default", antigravityIn("default")...)
				f.ignoreEvents()
				if viaMode {
					if err := f.SetMode(t.Context(), "mode", f.id, fullAccessMode); err != nil {
						t.Fatal(err)
					}
				} else {
					f.chooseMode(fullAccessMode)
				}
				f.settlesIn(fullAccessMode)
				f.update(update("default"))
				f.settlesIn(fullAccessMode)
				f.update(update("plan"))
				f.settlesIn("plan")
				if f.conversation(f.id).connected().fullAccess() {
					t.Error("the agent left full access but is still trusted")
				}
				f.update(update("default"))
				f.settlesIn("default")
			})
		}
	}
}

func TestFullAccessApprovesPermissions(t *testing.T) {
	f := openIn(t, fullAccessMode, antigravityIn("default")...)
	for prompt, option := range map[string]string{"permission": "allow", "own tool": "once"} {
		f.prompt(prompt, prompt)
		events := f.untilTurnEnds()
		if kinds := count(events); kinds[store.PermissionRequested] != 0 || said(t, events) != approvedWith(option) {
			t.Errorf("%s: said %q in %v", prompt, said(t, events), kinds)
		}
	}
	f.chooseMode("default")
	f.prompt("asks again", "permission")
	if err := f.Respond(t.Context(), "respond", f.id, f.permission(), "deny"); err != nil {
		t.Fatal(err)
	}
	if got := f.reply(); got != approvedWith("deny") {
		t.Errorf("agent received %s", got)
	}
}

func TestFullAccessApprovesNativeSubagents(t *testing.T) {
	f := openIn(t, fullAccessMode, antigravityIn("default")...)
	f.committed()
	f.prompt("prompt", "native")
	f.eventually("approving the child", func() bool {
		child, err := f.Store.NativeSubagent(t.Context(), f.id, acptest.ChildSession)
		return err == nil && len(f.LiveSnapshot(child.ID)) == 1
	})
	child := f.child()
	if live := f.LiveSnapshot(child.ID); !strings.Contains(string(live[0].Payload), "allowed") || child.Status != store.StatusWorking {
		t.Errorf("child = %+v saying %s", child, live[0].Payload)
	}
	if kinds := count(f.committed()); kinds[store.PermissionRequested] != 0 {
		t.Errorf("events = %v", kinds)
	}
}

func TestFullAccessStillAsksQuestions(t *testing.T) {
	f := openIn(t, fullAccessMode, antigravityIn("default")...)
	f.prompt("prompt", "question")
	if err := f.Answer(t.Context(), "answer", f.id, f.asked(), "accept", map[string]Answer{"question_0": {SelectedIDs: []string{"sqlite"}}}); err != nil {
		t.Fatal(err)
	}
	f.until(store.TurnCompleted)
	session, err := f.Store.Session(t.Context(), f.id)
	if err != nil {
		t.Fatal(err)
	}
	f.ask("9", "session/request_permission", `{"sessionId":"`+session.ACPSessionID+`","toolCall":{"toolCallId":"interaction_1","title":"Which plan?"},"options":[{"optionId":"1","name":"First","kind":"allow_once"}]}`)
	f.asked()
	if f.status() != store.StatusInput {
		t.Errorf("status = %s", f.status())
	}
}

func TestEnteringFullAccessResumesAPausedTurn(t *testing.T) {
	enter := map[string]func(*fixture) error{
		"option": func(f *fixture) error {
			return f.SetConfigOption(f.t.Context(), "full", f.id, "mode", text(f.t, fullAccessMode))
		},
		"mode": func(f *fixture) error { return f.SetMode(f.t.Context(), "full", f.id, fullAccessMode) },
	}
	for name, change := range enter {
		t.Run(name, func(t *testing.T) {
			f := openIn(t, "default", antigravityIn("default")...)
			f.prompt("prompt", "guarded")
			f.permission()
			session, err := f.Store.Session(t.Context(), f.id)
			if err != nil {
				t.Fatal(err)
			}
			f.ask("9", "elicitation/create", `{"sessionId":"`+session.ACPSessionID+`","mode":"form","message":"Continue?","requestedSchema":{"properties":{"a":{"type":"string"}}}}`)
			question := f.asked()
			if err := change(f); err != nil {
				t.Fatal(err)
			}
			if resolved := f.until(store.PermissionResolved); !strings.Contains(string(resolved.Payload), `"optionId":"allow"`) || !strings.Contains(string(resolved.Payload), `"status":"input"`) {
				t.Errorf("resolved = %s", resolved.Payload)
			}
			c := f.conversation(f.id)
			c.mu.Lock()
			_, open := c.requests[question]
			remaining := len(c.requests)
			c.mu.Unlock()
			if !open || remaining != 1 {
				t.Errorf("%d requests remain, question open = %t", remaining, open)
			}
			if err := f.Answer(t.Context(), "answer", f.id, question, "decline", nil); err != nil {
				t.Fatal(err)
			}
			if err := f.Cancel(t.Context(), "cancel", f.id); err != nil {
				t.Fatal(err)
			}
			if events := f.untilTurnEnds(); !strings.HasPrefix(said(t, events), approvedWith("allow")) {
				t.Errorf("said %q", said(t, events))
			}
		})
	}
	t.Run("native subagent", func(t *testing.T) {
		f := openIn(t, "default", antigravityIn("default")...)
		f.prompt("prompt", "native")
		if requested := f.until(store.PermissionRequested); requested.SessionID != f.child().ID {
			t.Errorf("requested = %+v", requested)
		}
		f.chooseMode(fullAccessMode)
		if resolved := f.until(store.PermissionResolved); resolved.SessionID != f.child().ID || !strings.Contains(string(resolved.Payload), `"optionId":"allow"`) {
			t.Errorf("resolved = %+v", resolved)
		}
	})
	t.Run("another mode", func(t *testing.T) {
		f := openIn(t, "default", antigravityIn("default")...)
		f.prompt("prompt", "permission")
		id := f.permission()
		f.chooseMode("auto")
		f.settlesIn("auto")
		if err := f.Respond(t.Context(), "respond", f.id, id, "allow"); err != nil {
			t.Errorf("the request was closed: %v", err)
		}
	})
}

func TestLeavingFullAccessStopsApprovalsBeforeTheAgentAnswers(t *testing.T) {
	f := openIn(t, fullAccessMode, antigravityIn("default")...)
	c := f.conversation(f.id)
	if err := c.acquire(t.Context()); err != nil {
		t.Fatal(err)
	}
	defer c.yield()
	f.chooseMode("default")
	l := c.connected()
	if err := l.request(newConn(io.Discard), json.RawMessage("9"), "session/request_permission", json.RawMessage(`{"sessionId":"`+l.acpSessionID+`","toolCall":{"toolCallId":"x"},"options":[{"optionId":"allow","kind":"allow_once"}]}`)); err != nil {
		t.Fatal(err)
	}
	f.permission()
}

func TestSubagentsOfAFullAccessSession(t *testing.T) {
	f := openIn(t, fullAccessMode, antigravityIn("auto")...)
	f.ignoreEvents()
	child := f.spawned(f.id, SpawnRequest{Prompt: "permission", Wait: true})
	cfg := f.configured(child.ID)
	if cfg.mode() != fullAccessMode || stringOf(cfg.Selections["mode"]) != fullAccessMode || cfg.Modes.CurrentModeID != fullAccessMode || child.Status != store.StatusIdle {
		t.Errorf("child = %+v", child)
	}
}

func TestARestrictedParentConfinesFullAccess(t *testing.T) {
	for _, tt := range []struct{ parent, defaults, want string }{
		{"plan", `{"configOptions":{"mode":"full-access"}}`, "plan"},
		{"plan", `{"modeId":"full-access"}`, "plan"},
		{"default", `{"configOptions":{"mode":"full-access"}}`, "default"},
		{"default", `{"modeId":"plan"}`, "plan"},
		{"default", `{"configOptions":{"mode":"plan"}}`, "plan"},
		{fullAccessMode, `{"configOptions":{"mode":"full-access"}}`, fullAccessMode},
	} {
		t.Run(tt.parent+" with "+tt.defaults, func(t *testing.T) {
			f := openIn(t, tt.parent, antigravityIn("default")...)
			f.ignoreEvents()
			f.saveDefaults(`{"targets":{"other":` + tt.defaults + `}}`)
			child := f.spawned(f.id, SpawnRequest{Prompt: "hello", Target: "other", Wait: true})
			f.id = child.ID
			f.settlesIn(tt.want)
		})
	}
}
