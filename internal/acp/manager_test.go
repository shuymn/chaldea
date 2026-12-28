package acp

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/attachments"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/store"
)

const waitTimeout = 30 * time.Second

func TestMain(m *testing.M) { acptest.Main(m) }

type fixture struct {
	*Manager
	t       *testing.T
	dataDir string
	journal string
	library *attachments.Library
	events  chan store.Event
	observe atomic.Pointer[func(store.Event)]
	live    chan LiveFrame
	id      string
	pid     int
}

func openManager(t *testing.T, dataDir string, env ...string) *fixture {
	t.Helper()
	target := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadUnsupported)
	for i := 0; i < len(env); i += 2 {
		target.Env[env[i]] = env[i+1]
	}
	f := &fixture{t: t, dataDir: dataDir, journal: filepath.Join(dataDir, "journal"), events: make(chan store.Event, 64), live: make(chan LiveFrame, 1024)}
	st, err := store.Open(t.Context(), dataDir, func(committed []store.Event) {
		for _, event := range committed {
			if observe := f.observe.Load(); observe != nil {
				(*observe)(event)
			}
			f.events <- event
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	f.library = attachments.New(filepath.Join(dataDir, "attachments"), st)
	f.Manager, err = NewManager(t.Context(), Options{
		Store:       st,
		Attachments: f.library,
		Targets:     map[string]config.Target{"example": target},

		Runner: hostrunner.New(hostrunner.Options{DataDir: dataDir}),

		PublishLive: func(frame LiveFrame) { f.live <- frame },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(f.Close)
	return f
}

func openSession(t *testing.T, cancelGrace time.Duration, env ...string) *fixture {
	t.Helper()
	dataDir := t.TempDir()
	f := openManager(t, dataDir, env...)
	f.cancelGrace = cancelGrace

	if err := f.Create(t.Context(), "create", NewSession{Kind: store.KindMain, Target: "example", Cwd: dataDir}); err != nil {
		t.Fatal(err)
	}
	f.id = f.until(store.SessionCreated).SessionID
	var opened struct {
		Session store.Session `json:"session"`
	}
	if err := json.Unmarshal(f.until(store.SessionUpdated).Payload, &opened); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Sscanf(opened.Session.ACPSessionID, "agent-session-%d", &f.pid); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *fixture) until(kind store.Kind) store.Event {
	f.t.Helper()
	timeout := time.After(waitTimeout)
	for {
		select {
		case event := <-f.events:
			if event.Kind == kind {
				return event
			}
		case <-timeout:
			f.t.Fatalf("no %s", kind)
		}
	}
}

func (f *fixture) prompt(requestID, text string) {
	f.t.Helper()
	if err := f.Prompt(f.t.Context(), requestID, f.id, store.TextPrompt(text)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) untilCancelled() {
	f.t.Helper()
	if completed := f.until(store.TurnCompleted); !strings.Contains(string(completed.Payload), `"stopReason":"cancelled"`) {
		f.t.Errorf("completed = %s", completed.Payload)
	}
}

func (f *fixture) eventually(what string, done func() bool) {
	f.t.Helper()
	for deadline := time.Now().Add(waitTimeout); !done(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			f.t.Fatalf("%s did not happen", what)
		}
	}
}

func (f *fixture) exited() bool { return errors.Is(syscall.Kill(f.pid, 0), syscall.ESRCH) }

func TestStubbornAgentIsStoppedAfterCancel(t *testing.T) {
	f := openSession(t, time.Millisecond)
	f.prompt("prompt", "ignore cancel")
	if err := f.Prompt(t.Context(), "second", f.id, store.TextPrompt("hello")); !errors.Is(err, ErrBusy) {
		t.Errorf("concurrent prompt: %v", err)
	}
	if err := f.Cancel(t.Context(), "cancel", f.id); err != nil {
		t.Fatal(err)
	}
	f.untilCancelled()
	f.Close()
	if !f.exited() {
		t.Errorf("agent %d still runs", f.pid)
	}
	initialize := acptest.Journal(t, f.journal)[0]
	want := `{"clientCapabilities":{"_meta":{"terminal_output":true,"terminal_output_delta":true},"elicitation":{"form":{}},"fs":{"readTextFile":false,"writeTextFile":false},"plan":{},"session":{"compaction":{},"configOptions":{"boolean":{}},"notices":{}},"subagents":{},"terminal":false},"clientInfo":{"name":"chaldea","version":"0.1.0"},"protocolVersion":1}`
	if string(initialize.Params) != want {
		t.Errorf("initialize = %s", initialize.Params)
	}
}

func TestCancelStopsAgentThatDoesNotReadThePrompt(t *testing.T) {
	f := openSession(t, 10*time.Millisecond)
	f.prompt("stall", "stop reading")
	f.until(store.TurnCompleted)
	f.prompt("blocked", strings.Repeat("x", 1<<20))
	c := f.conversation(f.id)
	var blocked *turn
	f.eventually("sending the prompt", func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		blocked = c.turn
		return blocked != nil && blocked.link != nil
	})
	select {
	case <-blocked.sent:
		t.Fatal("the prompt fit into the pipe")
	case <-time.After(50 * time.Millisecond):
	}
	if err := f.Cancel(t.Context(), "cancel", f.id); err != nil {
		t.Fatal(err)
	}
	f.untilCancelled()
	f.prompt("recovered", "hello")
	if completed := f.until(store.TurnCompleted); !strings.Contains(string(completed.Payload), `"stopReason":"end_turn"`) {
		t.Errorf("completed = %s", completed.Payload)
	}
	f.eventually("stopping the agent", f.exited)
}

func TestArchiveStopsRunningTurnAndAgent(t *testing.T) {
	for _, tt := range []struct {
		prompt string
		grace  time.Duration
		wait   store.Kind
	}{
		{"wait", time.Hour, ""},
		{"permission", time.Hour, store.PermissionRequested},
		{"ignore cancel", time.Millisecond, store.UserMessage},
	} {
		t.Run(tt.prompt, func(t *testing.T) {
			f := openSession(t, tt.grace)
			f.prompt("prompt", tt.prompt)
			if tt.wait == "" {
				<-f.live
			} else {
				f.until(tt.wait)
			}
			if err := f.SetLifecycle(t.Context(), "archive", f.id, store.LifecycleArchived); err != nil {
				t.Fatal(err)
			}
			if tt.wait == store.PermissionRequested {
				f.until(store.PermissionResolved)
			}
			f.until(store.TurnCompleted)
			f.eventually("stopping the agent", f.exited)
			session, err := f.Store.Session(t.Context(), f.id)
			if err != nil || session.Lifecycle != store.LifecycleArchived || session.Status != store.StatusIdle {
				t.Errorf("session = %+v, %v", session, err)
			}
		})
	}
}

func TestArchivedSessionReleasesAgentAfterEachTurn(t *testing.T) {
	f := openSession(t, time.Hour)
	if err := f.SetLifecycle(t.Context(), "archive", f.id, store.LifecycleArchived); err != nil {
		t.Fatal(err)
	}
	f.eventually("stopping the idle agent", f.exited)
	f.prompt("prompt", "hello")
	f.until(store.TurnCompleted)
	c := f.conversation(f.id)
	f.eventually("releasing the agent", func() bool { return c.connected() == nil })
}

func TestSessionParamsFollowAgentCapabilities(t *testing.T) {
	servers := []json.RawMessage{
		json.RawMessage(`{"name":"stdio","command":"docs-server"}`),
		json.RawMessage(`{"type":"http","name":"http","url":"https://example.com/mcp"}`),
		json.RawMessage(`{"type":"sse","name":"sse","url":"https://example.com/sse"}`),
	}
	for _, tt := range []struct {
		advertised  string
		servers     []json.RawMessage
		directories bool
	}{
		{`{}`, servers[:1], false},
		{`{"mcpCapabilities":{"http":true}}`, servers[:2], false},
		{`{"mcpCapabilities":{"http":true,"sse":true},"sessionCapabilities":{"additionalDirectories":{}}}`, servers, true},
		{`{"sessionCapabilities":{"additionalDirectories":null}}`, servers[:1], false},
	} {
		var c capabilities
		if err := json.Unmarshal([]byte(tt.advertised), &c); err != nil {
			t.Fatal(err)
		}
		params, err := c.sessionParams("/workspace/demo-app", nil, servers)
		if err != nil {
			t.Fatal(err)
		}
		got := params["mcpServers"].([]json.RawMessage)
		if !slices.EqualFunc(got, tt.servers, func(a, b json.RawMessage) bool { return string(a) == string(b) }) {
			t.Errorf("%s: servers = %s", tt.advertised, got)
		}
		_, err = c.sessionParams("/workspace/demo-app", []string{"/workspace/shared"}, nil)
		if tt.directories != (err == nil) || err != nil && !errors.Is(err, errAdditionalDirectories) {
			t.Errorf("%s: additional directories = %v", tt.advertised, err)
		}
	}
}
