package acp

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/store"
)

func (f *fixture) child() store.Session {
	f.t.Helper()
	child, err := f.Store.NativeSubagent(f.t.Context(), f.id, acptest.ChildSession)
	if err != nil {
		f.t.Fatal(err)
	}
	return child
}

func TestNativeSubagentsAreReadOnlySessions(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Claude)
	f.prompt("prompt", "native")
	requested := f.until(store.PermissionRequested)
	child := f.child()
	if requested.SessionID != child.ID || !child.ReadOnly || !child.CanCancel || child.Kind != store.KindSubagent || child.Title != "Counter" || child.Description != "Counts" || child.Status != store.StatusApproval {
		t.Errorf("child = %+v", child)
	}
	var cfg SessionConfig
	if err := json.Unmarshal(child.Config, &cfg); err != nil || cfg.Usage == nil || cfg.Usage.Used != 7 || len(cfg.ConfigOptions) != 1 {
		t.Errorf("child config = %s, %v", child.Config, err)
	}
	if _, parent, err := f.conversation(f.id).settings(t.Context()); err != nil || parent.Usage != nil || len(parent.ConfigOptions) != 3 {
		t.Errorf("parent config = %+v, %v", parent, err)
	}

	for name, change := range map[string]func() error{
		"prompt": func() error { return f.Prompt(t.Context(), "p", child.ID, store.TextPrompt("x")) },
		"queue":  func() error { return f.Enqueue(t.Context(), "q", child.ID, store.TextPrompt("x")) },
		"steer":  func() error { return f.Steer(t.Context(), "s", child.ID, "", store.TextPrompt("x")) },
		"target": func() error { return f.SetTarget(t.Context(), "t", child.ID, "example", nil, "") },
		"mode":   func() error { return f.SetMode(t.Context(), "m", child.ID, "code") },
		"option": func() error { return f.SetConfigOption(t.Context(), "o", child.ID, "model", text(t, "large")) },
	} {
		if err := change(); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s = %v", name, err)
		}
	}

	var permission struct {
		PermissionID string `json:"permissionId"`
	}
	decode(t, requested, &permission)
	if err := f.Respond(t.Context(), "respond", child.ID, permission.PermissionID, "allow"); err != nil {
		t.Fatal(err)
	}
	f.eventually("streaming the answer of the child", func() bool { return len(f.LiveSnapshot(child.ID)) == 1 })
	if err := f.Cancel(t.Context(), "cancel", child.ID); err != nil {
		t.Fatal(err)
	}
	f.until(store.TurnCompleted)
	f.until(store.TurnCompleted)

	page, err := f.Transcript(t.Context(), child.ID, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := []store.Kind{
		store.TurnStarted, store.UserMessage, store.UsageUpdated, store.ConfigUpdated, store.ToolCall,
		store.PermissionRequested, store.PermissionResolved, store.AgentMessage, store.TurnCompleted,
	}
	if got := kindsOf(page.Events); !slices.Equal(got, want) || !strings.Contains(string(page.Events[7].Payload), "allowed") || !strings.Contains(string(page.Events[8].Payload), `"stopReason":"cancelled"`) {
		t.Errorf("transcript = %v", got)
	}
	child = f.child()
	if child.Title != "" || child.CanCancel || child.Status != store.StatusIdle {
		t.Errorf("child = %+v", child)
	}
	if err := f.Cancel(t.Context(), "again", child.ID); !errors.Is(err, ErrInvalid) {
		t.Errorf("cancelling a child that forbids it = %v", err)
	}
}

func TestSubagentsEndWithTheirAgent(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Claude)
	l := f.conversation(f.id).connected()
	announce := func(update string) {
		t.Helper()
		if err := l.notification("session/update", json.RawMessage(`{"sessionId":"`+l.acpSessionID+`","update":{"sessionUpdate":"subagent_update","sessionId":"`+acptest.ChildSession+`",`+update+`}}`)); err != nil {
			t.Fatal(err)
		}
	}
	announce(`"title":"One","cwd":"/workspace/acme","capabilities":{"cancel":{}},"state":{"state":"running"}`)
	first := f.child()
	if first.Cwd != "/workspace/acme" || first.Status != store.StatusWorking {
		t.Errorf("child = %+v", first)
	}
	announce(`"cwd":null,"description":"Two"`)
	if patched := f.child(); patched.Cwd != f.dataDir || patched.Title != "One" || patched.Description != "Two" || !patched.CanCancel || patched.Status != store.StatusWorking {
		t.Errorf("child = %+v", patched)
	}
	if err := f.SetLifecycle(t.Context(), "archive", f.id, store.LifecycleArchived); err != nil {
		t.Fatal(err)
	}
	failed := f.until(store.TurnFailed)
	if child := f.child(); failed.SessionID != child.ID || child.ID != first.ID || child.CanCancel || child.Status != store.StatusFailed {
		t.Errorf("child = %+v, failed = %+v", child, failed)
	}
}

func TestAMessageDoesNotStartASubagent(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Codex)
	l := f.conversation(f.id).connected()
	notify := func(update string) {
		t.Helper()
		if err := l.notification("session/update", json.RawMessage(`{"sessionId":"`+l.acpSessionID+`","update":`+update+`}`)); err != nil {
			t.Fatal(err)
		}
	}
	state := func(state string) {
		t.Helper()
		notify(`{"sessionUpdate":"subagent_update","sessionId":"` + acptest.ChildSession + `","state":{"state":"` + state + `"}}`)
	}
	state("idle")
	notify(`{"sessionUpdate":"session_message","messageId":"m","senderSessionId":"` + l.acpSessionID + `","recipientSessionId":"` + acptest.ChildSession + `","content":[{"type":"text","text":"for later"}]}`)
	child := f.child()
	if child.Status != store.StatusIdle || child.Title != "for later" {
		t.Errorf("child = %+v", child)
	}
	state("running")
	if child := f.child(); child.Status != store.StatusWorking {
		t.Errorf("status = %s", child.Status)
	}
	state("idle")
	page, err := f.Transcript(t.Context(), child.ID, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if got := kindsOf(page.Events); !slices.Equal(got, []store.Kind{store.UserMessage, store.TurnStarted, store.TurnCompleted}) || page.Events[0].TurnID != "" {
		t.Errorf("events = %v", got)
	}
	if said, err := page.Text(); err != nil || said != "User:\nfor later" {
		t.Errorf("text = %q, %v", said, err)
	}
}
