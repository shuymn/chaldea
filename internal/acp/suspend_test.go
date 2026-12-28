package acp

import (
	"encoding/json"
	"io"
	"slices"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/store"
)

func TestResumedTurnsDescribeTheInterruption(t *testing.T) {
	image := store.PromptPart{Attachment: &store.Attachment{ID: "image-1", Name: "shot.png", MimeType: "image/png", Size: 1}}
	asked := store.NewPrompt(store.PromptPart{Text: "look at "}, image)
	briefed := &handoff{briefing: "summary"}
	stopped := []interruptedSubagent{{id: "child-1", title: `Say "hi"`, target: "example"}, {id: "child-2", target: "other"}}
	notice := "The following subagent sessions were stopped by the daemon restart and did not resume automatically:\n" +
		"- `child-1` (\"Say \\\"hi\\\"\", target `example`)\n" +
		"- `child-2` (target `other`)\n" +
		"\nInspect each subagent's progress with the chaldea MCP tool `history_read` (passing `sessionId`) " +
		"and check the workspace before repeating its work or spawning a new subagent."
	for name, tt := range map[string]struct {
		turn   turn
		images bool
		text   string
		parts  int
	}{
		"undelivered":              {turn{prompt: asked, resumed: true}, true, asked.AgentText(), 2},
		"undelivered with handoff": {turn{prompt: asked, resumed: true, handoff: briefed}, true, asked.AgentText(), 2},
		"handed off":               {turn{prompt: asked, resumed: true, wasDelivered: true, handoff: briefed}, true, resumedTurnPrompt, 1},
		"reopened":                 {turn{prompt: asked, resumed: true, wasDelivered: true}, true, resumedTurnPrompt + repeatedRequestPreface + asked.AgentText() + store.NewPrompt(image).AgentText(), 2},
		"reopened without images":  {turn{prompt: asked, resumed: true, wasDelivered: true}, false, resumedTurnPrompt + repeatedRequestPreface + asked.AgentText(), 1},

		"undelivered with subagents": {turn{prompt: asked, resumed: true, interrupted: stopped}, true, asked.AgentText() + "\n\n---\n\n" + notice, 3},
		"undelivered with subagents and without images": {
			turn{prompt: asked, resumed: true, interrupted: stopped}, false, asked.AgentText() + "\n\n---\n\n" + notice, 3,
		},
		"undelivered compact with subagents": {
			turn{prompt: store.TextPrompt("/compact"), resumed: true, interrupted: stopped}, true, "/compact", 1,
		},
		"handed off with subagents": {
			turn{prompt: asked, resumed: true, wasDelivered: true, handoff: briefed, interrupted: stopped}, true, resumedTurnPrompt + "\n\n" + notice, 1,
		},
		"reopened with subagents": {
			turn{prompt: asked, resumed: true, wasDelivered: true, interrupted: stopped}, true,
			resumedTurnPrompt + "\n\n" + notice + repeatedRequestPreface + asked.AgentText() + store.NewPrompt(image).AgentText(), 2,
		},
	} {
		request := tt.turn.request(tt.images)
		if len(request.Parts) != tt.parts || request.AgentText() != tt.text {
			t.Errorf("%s = %+v", name, request)
		}
	}
}

func TestOnlySubagentsDependOnTheirAncestors(t *testing.T) {
	session := func(id string, kind store.SessionKind, parentID string) store.Session {
		return store.Session{ID: id, Kind: kind, ParentID: parentID}
	}
	sessions := map[string]store.Session{}
	for _, s := range []store.Session{
		session("main", store.KindMain, ""),
		session("side", store.KindSide, "main"),
		session("sub", store.KindSubagent, "main"),
		session("nested", store.KindSubagent, "sub"),
		session("beside", store.KindSubagent, "side"),
		session("orphan", store.KindSubagent, ""),
		session("abandoned", store.KindSubagent, "missing"),
		session("own parent", store.KindSubagent, "own parent"),
		session("cycle a", store.KindSubagent, "cycle b"),
		session("cycle b", store.KindSubagent, "cycle a"),
		session("cycle entrant", store.KindSubagent, "cycle a"),
	} {
		sessions[s.ID] = s
	}
	lookup := func(id string) (store.Session, bool) {
		found, ok := sessions[id]
		return found, ok
	}
	for _, tt := range []struct {
		id   string
		busy []string
		want bool
	}{
		{"main", nil, true},
		{"main", []string{"main"}, true},
		{"side", []string{"main"}, true},
		{"sub", nil, true},
		{"sub", []string{"sub"}, true},
		{"sub", []string{"side"}, true},
		{"sub", []string{"main"}, false},
		{"beside", nil, true},
		{"beside", []string{"main"}, true},
		{"beside", []string{"side"}, false},
		{"nested", nil, true},
		{"nested", []string{"sub"}, false},
		{"nested", []string{"main"}, false},
		{"orphan", nil, false},
		{"abandoned", nil, false},
		{"own parent", nil, false},
		{"cycle a", nil, false},
		{"cycle entrant", nil, false},
	} {
		busy := func(id string) bool { return slices.Contains(tt.busy, id) }
		if got := independent(sessions[tt.id], lookup, busy); got != tt.want {
			t.Errorf("%s with %q busy = %t", tt.id, tt.busy, got)
		}
	}
}

func TestToolLogListsUnsettledCalls(t *testing.T) {
	var log toolLog
	log.observe("b", "execute", "make", "in_progress")
	log.observe("a", "read", "main.go", "")
	log.observe("c", "edit", "main.go", "pending")
	log.observe("c", "", "", "completed")
	log.observe("d", "edit", "main.go", "failed")
	log.observe("d", "", "late title", "")
	if got := log.unsettled(); !slices.Equal(got, []string{"a", "b"}) {
		t.Errorf("unsettled = %q", got)
	}
}

func TestATurnStartedDuringShutdownIsSuspended(t *testing.T) {
	f := openSession(t, time.Hour)
	f.Close()
	f.prompt("late", "hello")
	f.until(store.UserMessage)
	if suspended := f.until(store.TurnSuspended); string(suspended.Payload) != `{"delivered":false}` {
		t.Errorf("suspended = %s", suspended.Payload)
	}
	if status := f.status(); status != store.StatusWorking {
		t.Errorf("status = %s", status)
	}
}

func TestAStoppingAgentCannotDisturbASuspendedTurn(t *testing.T) {
	f := openSession(t, time.Hour)
	f.prompt("prompt", "wait")
	f.untilStreamed()
	c := f.conversation(f.id)
	l := c.connected()
	f.Close()
	f.until(store.TurnSuspended)
	c.mu.Lock()
	c.link = l
	c.mu.Unlock()
	if err := l.request(newConn(io.Discard), json.RawMessage("1"), "session/request_permission", json.RawMessage(
		`{"sessionId":"`+l.acpSessionID+`","toolCall":{"toolCallId":"x","title":"make"},"options":[]}`)); err != nil {
		t.Fatal(err)
	}
	if err := l.notification("session/update", json.RawMessage(
		`{"sessionId":"`+l.acpSessionID+`","update":{"sessionUpdate":"tool_call","toolCallId":"x","title":"make"}}`)); err != nil {
		t.Fatal(err)
	}
	if status := f.status(); status != store.StatusWorking || len(f.events) != 0 {
		t.Errorf("status = %s with %d more events", status, len(f.events))
	}
}
