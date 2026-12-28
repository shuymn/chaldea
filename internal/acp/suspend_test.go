package acp

import (
	"encoding/json"
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/store"
)

func TestResumedTurnsDescribeTheInterruption(t *testing.T) {
	image := store.PromptPart{Attachment: &store.Attachment{ID: "image-1", Name: "shot.png", MimeType: "image/png", Size: 1}}
	asked := store.NewPrompt(store.PromptPart{Text: "look at "}, image)
	briefed := &handoff{briefing: "summary"}
	for name, tt := range map[string]struct {
		turn   turn
		images bool
		text   string
		parts  int
	}{
		"undelivered":              {turn{prompt: asked, resumed: true}, true, asked.AgentText(), 2},
		"undelivered with handoff": {turn{prompt: asked, resumed: true, handoff: briefed}, true, asked.AgentText(), 2},
		"handed off":               {turn{prompt: asked, resumed: true, wasDelivered: true, handoff: briefed}, true, resumedTurnPrompt, 1},
		"reopened":                 {turn{prompt: asked, resumed: true, wasDelivered: true}, true, resumedTurnPrompt + repeatedRequestPreface + asked.AgentText(), 2},
		"reopened without images":  {turn{prompt: asked, resumed: true, wasDelivered: true}, false, resumedTurnPrompt + repeatedRequestPreface + asked.AgentText(), 1},
	} {
		request := tt.turn.request(tt.images)
		if len(request.Parts) != tt.parts || !strings.HasPrefix(request.AgentText(), tt.text) {
			t.Errorf("%s = %+v", name, request)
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
