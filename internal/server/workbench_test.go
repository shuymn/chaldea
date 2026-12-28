package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner/sshtest"
	"github.com/shuymn/chaldea/internal/pty"
	"github.com/shuymn/chaldea/internal/store"
)

type object = map[string]any

func (d *daemon) concurrently(attempts int, requestID, kind string, payload any) {
	d.t.Helper()
	var posting sync.WaitGroup
	for range attempts {
		posting.Go(func() {
			if status, body := d.post(requestID, kind, payload); status != http.StatusAccepted {
				d.t.Errorf("%s = %d %s", kind, status, body)
			}
		})
	}
	posting.Wait()
}

func (d *daemon) queue(sessionID string) []store.QueueItem {
	d.t.Helper()
	snapshot, err := d.store.Snapshot(d.t.Context())
	if err != nil {
		d.t.Fatal(err)
	}
	return snapshot.Queues[sessionID]
}

func texts(items []store.QueueItem) []string {
	found := []string{}
	for _, item := range items {
		found = append(found, item.Prompt.Summary())
	}
	return found
}

func (d *daemon) history(sessionID string, kind store.Kind) []store.Event {
	d.t.Helper()
	events, err := d.store.EventsAfter(d.t.Context(), 0, 100_000)
	if err != nil {
		d.t.Fatal(err)
	}
	return slices.DeleteFunc(events, func(event store.Event) bool { return event.SessionID != sessionID || event.Kind != kind })
}

func (d *daemon) prompts(sessionID string) []string {
	d.t.Helper()
	found := []string{}
	for _, event := range d.history(sessionID, store.UserMessage) {
		found = append(found, field[store.Prompt](d.t, event).Summary())
	}
	return found
}

func (d *daemon) sent() []string {
	d.t.Helper()
	var found []string
	for _, m := range acptest.Journal(d.t, d.journal) {
		if m.Method != "session/prompt" {
			continue
		}
		var params struct {
			Prompt []struct {
				Text string `json:"text"`
			} `json:"prompt"`
		}
		if err := json.Unmarshal(m.Params, &params); err != nil {
			d.t.Fatal(err)
		}
		found = append(found, params.Prompt[0].Text)
	}
	return found
}

func (d *daemon) createSession(s *stream, payload object) store.Session {
	d.t.Helper()
	if payload["target"] == nil {
		payload["target"] = "example"
	}
	d.command("session.create", payload)
	created := s.created()
	return created
}

func (d *daemon) running(s *stream) string {
	d.t.Helper()
	id := d.createSession(s, object{}).ID
	d.command("session.prompt", prompt(id, "wait"))
	s.untilLive(store.AgentMessageChunk)
	return id
}

func (s *stream) untilPrompt(text string) {
	s.t.Helper()
	s.untilMatch(func(event store.Event) bool {
		return event.Kind == store.UserMessage && field[store.Prompt](s.t, event).Summary() == text
	})
}

func TestQueueRunsIdleImmediatelyAndDrainsAfterEachTurn(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	id := d.createSession(s, object{}).ID
	d.command("session.queue.add", prompt(id, "permission"))
	requested := field[struct {
		PermissionID string `json:"permissionId"`
	}](t, s.until(store.PermissionRequested))
	if queued := d.queue(id); len(queued) != 0 {
		t.Errorf("an idle session queued %+v", queued)
	}

	d.concurrently(20, "add-b", "session.queue.add", prompt(id, "b"))
	for _, text := range []string{"a", "c", "dropped"} {
		d.command("session.queue.add", prompt(id, text))
	}
	queued := d.queue(id)
	if got := texts(queued); !slices.Equal(got, []string{"b", "a", "c", "dropped"}) {
		t.Fatalf("queue = %q", got)
	}
	b, a, c, dropped := queued[0].ID, queued[1].ID, queued[2].ID, queued[3].ID
	d.command("session.queue.remove", object{"sessionId": id, "itemId": dropped})
	quotes := []store.Quote{{SourceID: "m1", Kind: "message", Title: "Answer", EndOffset: 4, Excerpt: "text", Comment: "why"}}
	d.command("session.queue.update", object{"sessionId": id, "itemId": c, "text": "c2", "quotes": quotes})
	d.command("session.queue.reorder", object{"sessionId": id, "itemIds": []string{a, b, c}})
	for name, invalid := range map[string]object{
		"session.queue.reorder": {"sessionId": id, "itemIds": []string{a, a, b}},
		"session.queue.remove":  {"sessionId": id, "itemId": dropped},
		"session.queue.update":  {"sessionId": id, "itemId": a, "text": " "},
	} {
		if status, _ := d.post("invalid", name, invalid); status != http.StatusBadRequest {
			t.Errorf("%s = %d", name, status)
		}
	}
	if joined := d.connect(0).bootstrap.Queues[id]; !slices.Equal(texts(joined), []string{"a", "b", "c2"}) {
		t.Errorf("bootstrap queue = %+v", joined)
	}

	d.command("permission.respond", object{"sessionId": id, "permissionId": requested.PermissionID, "optionId": "allow"})
	for _, text := range []string{"a", "b", "c2"} {
		s.untilPrompt(text)
	}
	s.until(store.TurnCompleted)
	if got := d.prompts(id); !slices.Equal(got, []string{"permission", "a", "b", "c2"}) {
		t.Errorf("prompts = %q", got)
	}
	if last := field[store.Prompt](t, d.history(id, store.UserMessage)[3]); len(last.Parts) != 2 || *last.Parts[0].Quote != quotes[0] {
		t.Errorf("prompt = %+v", last)
	}
	if sent := d.sent(); !strings.Contains(sent[3], "> text\nComment on quote 1:\n  why\n\nc2") {
		t.Errorf("agent received %q", sent[3])
	}
	if stored, _ := d.session(id); stored.Status != store.StatusIdle || len(d.queue(id)) != 0 {
		t.Errorf("stored = %+v, queue = %+v", stored, d.queue(id))
	}
	for _, event := range d.history(id, store.QueueUpdated) {
		if event.InHandoff {
			t.Error("queue updates are part of handoffs")
		}
	}
}

func TestFailedTurnHoldsItsQueue(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	id := d.createSession(s, object{}).ID
	d.command("session.prompt", prompt(id, "permission"))
	requested := s.until(store.PermissionRequested)
	d.command("session.queue.add", prompt(id, "held"))
	stored, _ := d.session(id)
	var pid int
	if _, err := fmt.Sscanf(stored.ACPSessionID, "agent-session-%d", &pid); err != nil {
		t.Fatal(err)
	}
	agent, err := os.FindProcess(pid)
	if err != nil {
		t.Fatal(err)
	}
	if err := agent.Kill(); err != nil {
		t.Fatal(err)
	}
	if failed := s.until(store.TurnFailed); failed.TurnID != requested.TurnID || !slices.Equal(texts(d.queue(id)), []string{"held"}) {
		t.Errorf("failed = %+v, queue = %+v", failed, d.queue(id))
	}
	d.command("session.queue.add", prompt(id, "next"))
	s.untilPrompt("held")
	s.untilPrompt("next")
	s.until(store.TurnCompleted)
}

func TestSteerInterruptsAndKeepsTheQueue(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	id := d.running(s)
	for _, text := range []string{"first", "urgent"} {
		d.command("session.queue.add", prompt(id, text))
	}
	d.concurrently(20, "steer", "session.steer", object{"sessionId": id, "itemId": d.queue(id)[1].ID})
	if completed := s.until(store.TurnCompleted); !strings.Contains(string(completed.Payload), `"stopReason":"cancelled"`) {
		t.Errorf("completed = %s", completed.Payload)
	}
	s.untilPrompt("urgent")
	s.untilPrompt("first")
	s.until(store.TurnCompleted)

	d.command("session.prompt", prompt(id, "wait"))
	s.untilLive(store.AgentMessageChunk)
	d.command("session.queue.add", prompt(id, "later"))
	d.command("session.steer", prompt(id, "wait"))
	s.untilLive(store.AgentMessageChunk)
	if got := texts(d.queue(id)); !slices.Equal(got, []string{"later"}) {
		t.Errorf("queue = %q", got)
	}
	d.command("session.steer", prompt(id, "typed"))
	s.untilPrompt("typed")
	s.untilPrompt("later")
	s.until(store.TurnCompleted)
	d.command("session.steer", prompt(id, "idle steer"))
	s.untilPrompt("idle steer")
	s.until(store.TurnCompleted)
	if got, want := d.prompts(id), []string{"wait", "urgent", "first", "wait", "wait", "typed", "later", "idle steer"}; !slices.Equal(got, want) {
		t.Errorf("prompts = %q, want %q", got, want)
	}
	if status, _ := d.post("missing", "session.steer", object{"sessionId": id, "itemId": "missing"}); status != http.StatusBadRequest {
		t.Errorf("missing item = %d", status)
	}
}

func quote(title, excerpt string) object {
	return object{"quote": store.Quote{Title: title, Excerpt: excerpt, EndOffset: len(excerpt)}}
}

func (d *daemon) coldSession(s *stream) string {
	d.t.Helper()
	id := d.createSession(s, object{}).ID
	d.command("session.prompt", object{"sessionId": id, "parts": []object{{"text": "first "}, quote("Plan", "alpha")}})
	return id
}

func (d *daemon) starts() int {
	d.t.Helper()
	starts := 0
	for _, method := range d.methods() {
		if method == "initialize" {
			starts++
		}
	}
	return starts
}

func startSlowDaemon(t *testing.T) *daemon {
	t.Helper()
	journal := filepath.Join(t.TempDir(), "journal")
	target := acptest.Target(t, journal, acptest.LoadUnsupported)
	target.Env[acptest.DelayEnv] = "300ms"
	d := startDaemon(t, daemonOptions{targets: map[string]config.Target{
		"example": target, "broken": {Command: "/bin/sh", Args: []string{"-c", "sleep 0.3; exit 1"}},
	}})
	d.journal = journal
	return d
}

func TestSteeringAStartingAgentKeepsItsStartAndEarlierPrompts(t *testing.T) {
	d := startSlowDaemon(t)
	s := d.connect(0)
	id := d.coldSession(s)
	d.command("session.steer", object{"sessionId": id, "parts": []object{{"text": "second "}, quote("Draft", "beta")}})
	s.untilPrompt("second “beta”")
	d.command("session.steer", prompt(id, "third"))
	s.untilPrompt("third")
	if completed := s.until(store.TurnCompleted); !strings.Contains(string(completed.Payload), `"stopReason":"end_turn"`) {
		t.Errorf("completed = %s", completed.Payload)
	}
	sent := d.sent()
	if len(sent) != 1 || !strings.HasSuffix(sent[0], "first [Quote 1]\n\nsecond [Quote 2]\n\nthird") ||
		!strings.Contains(sent[0], "Quote 1 from source \"Plan\"") || !strings.Contains(sent[0], "Quote 2 from source \"Draft\"") {
		t.Errorf("sent = %q", sent)
	}
	if got := d.prompts(id); !slices.Equal(got, []string{"first “alpha”", "second “beta”", "third"}) {
		t.Errorf("recorded = %q", got)
	}
	d.command("session.prompt", prompt(id, "later"))
	s.untilPrompt("later")
	s.until(store.TurnCompleted)
	if sent := d.sent(); sent[len(sent)-1] != "later" {
		t.Errorf("a delivered prompt was repeated: %q", sent)
	}
	if starts := d.starts(); starts != 1 {
		t.Errorf("the agent started %d times", starts)
	}
}

func TestCarriedPromptSurvivesAFailedStart(t *testing.T) {
	d := startSlowDaemon(t)
	s := d.connect(0)
	id := d.createSession(s, object{"target": "broken"}).ID
	d.command("session.prompt", prompt(id, "first"))
	d.command("session.steer", prompt(id, "second"))
	s.untilPrompt("second")
	s.until(store.TurnFailed)
	d.command("session.target.set", object{"sessionId": id, "target": "example"})
	d.command("session.prompt", prompt(id, "third"))
	s.untilPrompt("third")
	s.until(store.TurnCompleted)
	if sent := d.sent(); len(sent) != 1 || !strings.HasSuffix(sent[0], "first\n\nsecond\n\nthird") {
		t.Errorf("sent = %q", sent)
	}
}

func TestStartingPromptIsNotRevivedAfterStop(t *testing.T) {
	d := startSlowDaemon(t)
	s := d.connect(0)

	stopped := d.coldSession(s)
	d.command("session.steer", prompt(stopped, "discarded"))
	d.command("session.cancel", object{"sessionId": stopped})
	d.command("session.queue.add", prompt(stopped, "after stop"))
	s.untilPrompt("after stop")
	s.until(store.TurnCompleted)
	if sent := d.sent(); len(sent) != 1 || !strings.HasSuffix(sent[len(sent)-1], "after stop") || strings.Contains(sent[len(sent)-1], "first") {
		t.Errorf("sent = %q", sent)
	}
}

func TestCancelReturnsTheQueueToTheDraft(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	id := d.running(s)
	key := "session:" + id
	d.command("draft.save", object{"key": key, "payload": []any{"typed"}})
	d.command("session.queue.add", prompt(id, "one"))
	d.command("session.queue.add", object{"sessionId": id, "parts": []object{{"text": "two "}, quote("Answer", "text"), {"text": " three"}}})
	s.until(store.QueueUpdated)
	s.until(store.QueueUpdated)
	d.concurrently(20, "cancel", "session.cancel", object{"sessionId": id})

	returned := field[struct {
		Items    []store.QueueItem `json:"items"`
		Returned []store.Prompt    `json:"returned"`
	}](t, s.until(store.QueueUpdated))
	if len(returned.Items) != 0 || len(returned.Returned) != 2 || returned.Returned[1].Summary() != "two “text” three" {
		t.Errorf("returned = %+v", returned)
	}
	s.until(store.TurnCompleted)
	b := d.connect(0).bootstrap
	var draft store.Prompt
	if err := json.Unmarshal(b.Drafts[key], &draft); err != nil {
		t.Fatal(err)
	}
	if len(b.Queues) != 0 || draft.Summary() != "one\n\ntwo “text” three\n\ntyped" {
		t.Errorf("queues = %+v, draft = %+v", b.Queues, draft)
	}
	saves := 0
	for _, event := range s.events {
		if event.Kind == store.DraftUpdated {
			saves++
		}
	}
	if saves != 1 {
		t.Errorf("the draft was announced %d times", saves)
	}
	if got := d.prompts(id); !slices.Equal(got, []string{"wait"}) {
		t.Errorf("prompts = %q", got)
	}
}

func TestArchivingDropsTheQueue(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	id := d.running(s)
	d.command("session.queue.add", prompt(id, "one"))
	s.until(store.QueueUpdated)
	d.command("session.lifecycle.set", object{"sessionId": id, "lifecycle": "archived"})
	if drained := s.until(store.QueueUpdated); string(drained.Payload) != `{"items":[]}` {
		t.Errorf("queue = %s", drained.Payload)
	}
	s.until(store.TurnCompleted)
	if b := d.connect(0).bootstrap; len(b.Queues) != 0 || len(b.Drafts) != 0 {
		t.Errorf("queues = %+v, drafts = %+v", b.Queues, b.Drafts)
	}
}

func handoffTargets(t *testing.T, journal string) map[string]config.Target {
	return map[string]config.Target{
		"example": acptest.Target(t, journal, acptest.LoadUnsupported),
		"other":   acptest.Target(t, journal, acptest.LoadUnsupported),
		"missing": {Command: "/workspace/missing-agent"},
	}
}

func TestSwitchingTargetsHandsTheConversationOver(t *testing.T) {
	journal := filepath.Join(t.TempDir(), "journal")
	d := startDaemon(t, daemonOptions{targets: handoffTargets(t, journal)})
	d.journal = journal
	s := d.connect(0)
	created := d.createSession(s, object{"configOptions": object{"model": "large"}})
	id := created.ID
	first := s.ready()
	d.command("session.prompt", prompt(id, "remember the walrus"))
	s.until(store.TurnCompleted)

	d.command("session.target.set", object{"sessionId": id, "target": "missing"})
	d.command("session.prompt", prompt(id, "lost"))
	s.until(store.TurnFailed)
	if stored, _ := d.session(id); stored.PendingHandoffFrom != "example" {
		t.Errorf("an undelivered handoff was dropped: %+v", stored)
	}

	if status, body := d.ask("target.probe", object{"target": "other"}); status != http.StatusOK {
		t.Fatalf("probe = %d %s", status, body)
	}
	switched := object{"sessionId": id, "target": "other", "configOptions": object{"effort": "high"}, "modeId": "code"}
	d.concurrently(20, "switch", "session.target.set", switched)
	if stored, _ := d.session(id); stored.Target != "other" || stored.PendingHandoffFrom != "example" || stored.Status != store.StatusIdle {
		t.Errorf("stored = %+v", stored)
	}
	d.command("session.prompt", prompt(id, "what animal?"))
	s.untilPrompt("what animal?")
	s.until(store.TurnCompleted)
	stored, cfg := d.session(id)
	if stored.PendingHandoffFrom != "" || stored.ACPSessionID == first.ACPSessionID || stored.ACPSessionID == "" {
		t.Errorf("stored = %+v", stored)
	}
	if values := currentValues(t, cfg); values["model"] != "small" || values["effort"] != "high" || cfg.Modes.CurrentModeID != "code" {
		t.Errorf("config = %v, %+v", values, cfg.Modes)
	}

	handoffs := d.history(id, store.HandoffRecorded)
	last := handoffs[len(handoffs)-1]
	recorded := field[store.Handoff](t, last)
	if !last.InHandoff || recorded.FromTarget != "example" || recorded.FromModel != "large" || recorded.ToTarget != "other" || recorded.ToModel != "small" || recorded.Turns != 2 {
		t.Errorf("handoff = %+v", recorded)
	}
	sent := d.sent()
	briefed := sent[len(sent)-1]
	for _, wanted := range []string{recorded.Summary, "remember the walrus", "echo: remember the walrus", "history_search", id, "what animal?"} {
		if !strings.Contains(briefed, wanted) {
			t.Errorf("the agent did not receive %q in %q", wanted, briefed)
		}
	}
	if !slices.Equal(d.prompts(id), []string{"remember the walrus", "lost", "what animal?"}) {
		t.Errorf("prompts = %q", d.prompts(id))
	}
	d.command("session.prompt", prompt(id, "again"))
	s.until(store.TurnCompleted)
	if sent := d.sent(); sent[len(sent)-1] != "again" {
		t.Errorf("the briefing was repeated: %q", sent[len(sent)-1])
	}

	for name, tt := range map[string]struct {
		payload object
		status  int
	}{
		"unknown": {object{"sessionId": id, "target": "unknown"}, 400},
		"same":    {object{"sessionId": id, "target": "other"}, 400},
	} {
		if status, _ := d.post(name, "session.target.set", tt.payload); status != tt.status {
			t.Errorf("%s = %d", name, status)
		}
	}
	d.command("session.prompt", prompt(id, "wait"))
	s.untilLive(store.AgentMessageChunk)
	if status, _ := d.post("busy", "session.target.set", object{"sessionId": id, "target": "example"}); status != http.StatusConflict {
		t.Errorf("running = %d", status)
	}
}

func TestHandoffCommands(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	id := d.createSession(s, object{}).ID
	opened := s.ready().ACPSessionID
	d.command("session.prompt", prompt(id, "secret plan"))
	s.until(store.TurnCompleted)

	d.command("session.prompt", prompt(id, "/handoff  continue\nhere"))
	s.untilPrompt("continue\nhere")
	s.until(store.TurnCompleted)
	explicit, _ := d.session(id)
	if sent := d.sent(); explicit.ACPSessionID == opened || !strings.Contains(sent[1], "secret plan") || !strings.HasSuffix(sent[1], "\n\ncontinue\nhere") {
		t.Errorf("handoff kept %q or sent %q", opened, sent)
	}
	d.command("session.handoff", object{"sessionId": id})
	if stored, _ := d.session(id); stored.PendingHandoffFrom != "example" || stored.ACPSessionID != "" {
		t.Errorf("stored = %+v", stored)
	}

	d.command("session.prompt", prompt(id, "continue"))
	s.untilPrompt("continue")
	s.until(store.TurnCompleted)
	d.command("session.prompt", prompt(id, "wait"))
	s.untilLive(store.AgentMessageChunk)
	if status, _ := d.post("busy", "session.handoff", object{"sessionId": id}); status != http.StatusConflict {
		t.Errorf("handoff while running = %d", status)
	}
	d.command("session.queue.add", prompt(id, "/handoff"))
	d.command("session.steer", prompt(id, "steered"))
	s.untilPrompt("steered")
	s.untilMatch(func(event store.Event) bool {
		return event.Kind == store.SessionUpdated && sessionOf(t, event).PendingHandoffFrom != ""
	})
	if stored, _ := d.session(id); stored.Status != store.StatusIdle || stored.ACPSessionID != "" || len(d.queue(id)) != 0 || slices.Contains(d.prompts(id), "/handoff") {
		t.Errorf("stored = %+v", stored)
	}
}

type requestedQuestion struct {
	QuestionID string         `json:"questionId"`
	Message    string         `json:"message"`
	Questions  []acp.Question `json:"questions"`
}

func TestQuestions(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	id := d.createSession(s, object{}).ID
	d.command("session.prompt", prompt(id, "question"))
	asked := field[requestedQuestion](t, s.until(store.QuestionRequested))
	if len(asked.Questions) != 1 {
		t.Fatalf("asked = %+v", asked)
	}
	if q := asked.Questions[0]; q.ID != "question_0" || q.Header != "Storage" || q.Text != "Which database?" || len(q.Options) != 2 || q.Options[0].Description != "Embedded" || !q.AllowCustom || q.MultiSelect {
		t.Errorf("asked = %+v", asked)
	}
	if stored, _ := d.session(id); stored.Status != store.StatusInput || !stored.Unread {
		t.Errorf("stored = %+v", stored)
	}
	answer := func(answers object) object {
		return object{"sessionId": id, "questionId": asked.QuestionID, "action": "accept", "answers": answers}
	}
	for _, invalid := range []object{
		answer(nil),
		answer(object{"question_0": object{"selectedIds": []string{"mysql"}}}),
		answer(object{"question_0": object{"selectedIds": []string{"sqlite", "postgres"}}}),
		answer(object{"question_1": object{"customText": "x"}}),
		{"sessionId": id, "questionId": asked.QuestionID, "action": "other"},
		{"sessionId": id, "questionId": "other", "action": "decline"},
	} {
		if status, _ := d.post("invalid", "question.respond", invalid); status != http.StatusBadRequest {
			t.Errorf("%v = %d", invalid, status)
		}
	}
	if status, _ := d.post("kind", "permission.respond", object{"sessionId": id, "permissionId": asked.QuestionID, "optionId": "sqlite"}); status != http.StatusBadRequest {
		t.Errorf("answered as a permission = %d", status)
	}
	d.concurrently(20, "answer", "question.respond", answer(object{"question_0": object{"selectedIds": []string{"sqlite"}, "customText": "WAL"}}))
	resolved := s.until(store.QuestionResolved)
	if want := `{"outcome":{"outcome":"answered","answers":{"question_0":{"selectedIds":["sqlite"],"customText":"WAL"}}},"questionId":"` + asked.QuestionID + `","status":"working","summary":"Which database? — SQLite, WAL"}`; string(resolved.Payload) != want {
		t.Errorf("resolved = %s", resolved.Payload)
	}
	if reply := field[store.TextPayload](t, s.until(store.AgentMessage)); reply.Content.Text != `{"action":"accept","content":{"question_0":"sqlite","question_0_custom":"WAL"}}` {
		t.Errorf("agent received %s", reply.Content.Text)
	}
	s.until(store.TurnCompleted)

	for action, want := range map[string]string{"decline": `{"action":"decline"}`, "cancel": `{"action":"cancel"}`} {
		d.command("session.prompt", prompt(id, "form"))
		asked := field[requestedQuestion](t, s.until(store.QuestionRequested))
		if action == "cancel" {
			d.command("session.cancel", object{"sessionId": id})
		} else {
			d.command("question.respond", object{"sessionId": id, "questionId": asked.QuestionID, "action": action})
		}
		if resolved := s.until(store.QuestionResolved); !strings.Contains(string(resolved.Payload), `{"outcome":"`+action) {
			t.Errorf("resolved = %s", resolved.Payload)
		}
		if reply := field[store.TextPayload](t, s.until(store.AgentMessage)); reply.Content.Text != want {
			t.Errorf("agent received %s", reply.Content.Text)
		}
		s.until(store.TurnCompleted)
	}
}

type answered struct {
	Data  json.RawMessage `json:"data"`
	Error string          `json:"error"`
}

func (d *daemon) query(kind string, payload any) (result answered) {
	d.t.Helper()
	_, body := d.ask(kind, payload)
	if err := json.Unmarshal([]byte(body), &result); err != nil {
		d.t.Fatal(err)
	}
	return result
}

func (d *daemon) ask(kind string, payload any) (int, string) {
	d.t.Helper()
	body, err := json.Marshal(object{"type": kind, "payload": payload})
	if err != nil {
		d.t.Fatal(err)
	}
	response, err := http.Post(d.url+"/api/queries", "application/json", strings.NewReader(string(body)))
	if err != nil {
		d.t.Error(err)
		return 0, ""
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil {
		d.t.Error(err)
	}
	return response.StatusCode, strings.TrimSpace(string(content))
}

func TestQuestionAskedOutsideATurnIsRecovered(t *testing.T) {
	dataDir := t.TempDir()
	d := startDaemon(t, daemonOptions{dataDir: dataDir})
	s := d.connect(0)
	id := d.createSession(s, object{}).ID
	if err := d.store.Update(t.Context(), func(tx *store.Tx) error {
		session, err := tx.Session(id)
		if err != nil {
			return err
		}
		session.Status = store.StatusInput
		return errors.Join(tx.SaveSession(session), tx.Append(store.NewEvent{
			SessionID: id, Kind: store.QuestionRequested, Payload: map[string]string{"questionId": "interrupted"},
		}))
	}); err != nil {
		t.Fatal(err)
	}
	d.stop()
	second := startDaemon(t, daemonOptions{dataDir: dataDir})
	resumed := second.connect(s.last)
	if resolved := resumed.until(store.QuestionResolved); string(resolved.Payload) != `{"outcome":{"outcome":"cancelled"},"questionId":"interrupted","status":"idle"}` {
		t.Errorf("resolved = %s", resolved.Payload)
	}
	if stored, _ := second.session(id); stored.Status != store.StatusIdle || len(second.history(id, store.TurnFailed)) != 0 {
		t.Errorf("stored = %+v", stored)
	}
}

func liveStatus(t *testing.T, events []store.Event, id string) store.Status {
	t.Helper()
	status := store.StatusIdle
	for _, event := range events {
		if event.SessionID != id {
			continue
		}
		switch event.Kind {
		case store.SessionUpdated:
			status = sessionOf(t, event).Status
		case store.TurnSuspended, store.TurnResumed:
			status = store.StatusWorking
		case store.TurnStarted, store.PermissionResolved, store.QuestionResolved:
			status = field[struct {
				Status store.Status `json:"status"`
			}](t, event).Status
		case store.PermissionRequested:
			status = store.StatusApproval
		case store.QuestionRequested:
			status = store.StatusInput
		case store.TurnCompleted:
			status = store.StatusIdle
		case store.TurnFailed:
			status = store.StatusFailed
		}
	}
	return status
}

func TestLiveStatusMatchesTheStoredOne(t *testing.T) {
	d := startSlowDaemon(t)
	s := d.connect(0)
	id := d.createSession(s, object{}).ID
	expect := func(step string, want store.Status) {
		t.Helper()
		events, err := d.store.EventsAfter(t.Context(), 0, 100_000)
		if err != nil {
			t.Fatal(err)
		}
		stored, _ := d.session(id)
		if live := liveStatus(t, events, id); live != want || stored.Status != want {
			t.Errorf("after %s: live %q, stored %q, want %q", step, live, stored.Status, want)
		}
	}
	d.command("session.prompt", prompt(id, "cold"))
	expect("prompt", store.StatusWorking)
	d.command("session.steer", prompt(id, "steered"))
	s.untilPrompt("steered")
	expect("steer", store.StatusWorking)
	s.until(store.TurnCompleted)
	expect("completion", store.StatusIdle)
	d.command("session.prompt", prompt(id, "permission"))
	requested := field[struct {
		PermissionID string `json:"permissionId"`
	}](t, s.until(store.PermissionRequested))
	expect("permission request", store.StatusApproval)
	d.command("session.queue.add", prompt(id, "question"))
	expect("queue", store.StatusApproval)
	d.command("permission.respond", object{"sessionId": id, "permissionId": requested.PermissionID, "optionId": "allow"})
	s.until(store.QuestionRequested)
	expect("question", store.StatusInput)
	d.command("session.steer", prompt(id, "wait"))
	s.untilPrompt("wait")
	expect("steering past a question", store.StatusWorking)
	d.command("session.cancel", object{"sessionId": id})
	s.until(store.TurnCompleted)
	expect("cancel", store.StatusIdle)
	if starts := d.starts(); starts != 1 {
		t.Errorf("the agent started %d times", starts)
	}
}

func TestInterruptedQuestionTurnIsRecovered(t *testing.T) {
	dataDir := t.TempDir()
	d := startDaemon(t, daemonOptions{dataDir: dataDir})
	s := d.connect(0)
	id := d.createSession(s, object{}).ID
	d.command("session.prompt", prompt(id, "question"))
	requested := s.until(store.QuestionRequested)
	d.command("session.queue.add", prompt(id, "survivor"))
	d.stop()

	second := startDaemon(t, daemonOptions{dataDir: dataDir})
	resumed := second.connect(requested.Seq)
	if resolved := resumed.until(store.QuestionResolved); resolved.TurnID != requested.TurnID {
		t.Errorf("resolved = %+v", resolved)
	}
	if event := resumed.until(store.TurnResumed); event.TurnID != requested.TurnID {
		t.Errorf("resumed = %+v", event)
	}
	resumed.untilPrompt("survivor")
	resumed.until(store.TurnCompleted)
	if got := second.prompts(id); !slices.Equal(got, []string{"question", "survivor"}) || len(second.queue(id)) != 0 {
		t.Errorf("prompts = %q, queue = %+v", got, second.queue(id))
	}
}

func TestArtifacts(t *testing.T) {
	dataDir := t.TempDir()
	d := startDaemon(t, daemonOptions{dataDir: dataDir})
	s := d.connect(0)
	session := d.createSession(s, object{})
	id := session.ID
	d.command("session.prompt", prompt(id, "hello"))
	turnID := s.until(store.TurnCompleted).TurnID
	notes := filepath.Join(session.Cwd, "notes.md")
	if err := os.WriteFile(notes, []byte("# Notes"), 0o600); err != nil {
		t.Fatal(err)
	}

	d.concurrently(20, "widget", "artifact.register", object{"sessionId": id, "kind": "widget", "title": "Latency Widget", "content": "<script>1</script>"})
	widgetEvent := s.until(store.ArtifactRegistered)
	widget := field[store.Artifact](t, widgetEvent)
	if !widgetEvent.InHandoff || widgetEvent.TurnID != turnID || widget.Title != "Latency Widget" {
		t.Errorf("widget = %+v %s", widgetEvent, widgetEvent.Payload)
	}
	if files, err := os.ReadDir(filepath.Join(dataDir, "widgets")); err != nil || len(files) != 1 {
		t.Errorf("widgets = %v, %v", files, err)
	}
	response, err := http.Get(d.url + "/widgets/" + widget.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if content, _ := io.ReadAll(response.Body); string(content) != "<script>1</script>" || response.Header.Get("Content-Security-Policy") != "" {
		t.Errorf("served %d %q", response.StatusCode, content)
	}

	d.command("artifact.register", object{"sessionId": id, "turnId": turnID, "kind": "markdown", "title": "notes.md", "path": "notes.md"})
	markdown := field[store.Artifact](t, s.until(store.ArtifactRegistered))
	if markdown.Path != notes {
		t.Errorf("markdown = %+v", markdown)
	}
	if err := os.Remove(notes); err != nil {
		t.Fatal(err)
	}
	read := d.query("artifact.read", object{"sessionId": id, "artifactId": markdown.ID})
	if want := fmt.Sprintf(`{"artifactId":%q,"sessionId":%q,"kind":"markdown","title":"notes.md","path":%q,"revision":1,"content":"# Notes"}`, markdown.ID, id, notes); string(read.Data) != want {
		t.Errorf("read = %s %s, want %s", read.Data, read.Error, want)
	}
	if status, _ := d.ask("artifact.read", object{"sessionId": "other", "artifactId": markdown.ID}); status != http.StatusNotFound {
		t.Errorf("artifact of another session = %d", status)
	}

	d.command("artifact.register", object{"sessionId": id, "kind": "widget", "title": "Latency Widget", "content": "<script>2</script>"})
	if updated := field[store.Artifact](t, s.until(store.ArtifactRegistered)); updated.ID != widget.ID || updated.Revision != 2 || updated.Path != widget.Path {
		t.Errorf("updated = %+v, want another revision of %+v", updated, widget)
	}
	if served, _ := os.ReadFile(widget.Path); string(served) != "<script>2</script>" {
		t.Errorf("snapshot = %q", served)
	}
	if err := os.WriteFile(notes, []byte("# Revised"), 0o600); err != nil {
		t.Fatal(err)
	}
	d.command("artifact.register", object{"sessionId": id, "kind": "markdown", "title": "Renamed", "path": notes})
	if updated := field[store.Artifact](t, s.until(store.ArtifactRegistered)); updated.ID != markdown.ID || updated.Title != "Renamed" {
		t.Errorf("updated = %+v, want another revision of %+v", updated, markdown)
	}
	if status, body := d.ask("artifact.read", object{"sessionId": id, "artifactId": markdown.ID}); status != http.StatusOK || !strings.Contains(body, "# Revised") || !strings.Contains(body, `"title":"Renamed"`) {
		t.Errorf("read = %d %s", status, body)
	}
	other := filepath.Join(session.Cwd, "other.md")
	if err := os.WriteFile(other, []byte("# Other"), 0o600); err != nil {
		t.Fatal(err)
	}
	d.command("artifact.register", object{"sessionId": id, "kind": "markdown", "title": "Renamed", "path": other})
	if separate := field[store.Artifact](t, s.until(store.ArtifactRegistered)); separate.ID == markdown.ID || separate.Revision != 1 {
		t.Errorf("another file replaced %+v with %+v", markdown, separate)
	}
	for _, invalid := range []object{
		{"kind": "widget", "title": "Latency Widget", "content": "rejected", "turnId": "missing"},
		{"kind": "image", "title": "x", "content": "x"},
		{"kind": "widget", "content": "x"},
		{"kind": "widget", "title": "x"},
		{"kind": "widget", "title": "x", "path": "missing.html"},
		{"kind": "widget", "title": "x", "path": "."},
		{"kind": "widget", "title": "x", "content": "x", "turnId": "missing"},
	} {
		invalid["sessionId"] = id
		if status, body := d.post("invalid", "artifact.register", invalid); status != http.StatusBadRequest {
			t.Errorf("%v = %d %s", invalid, status, body)
		}
	}
	if files, err := os.ReadDir(filepath.Join(dataDir, "widgets")); err != nil || len(files) != 1 {
		t.Errorf("rejected artifacts left %v, %v", files, err)
	}
	if served, _ := os.ReadFile(widget.Path); string(served) != "<script>2</script>" {
		t.Errorf("a rejected revision left %q", served)
	}
}

func TestHostsAreAnnouncedAndConstrained(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	if hosts := s.bootstrap.Hosts; len(hosts) != 1 || !hosts[0].Local || hosts[0].ID != "" {
		t.Errorf("hosts = %+v", hosts)
	}
	d.concurrently(20, "save", "host.save", object{"id": "remote-dev", "name": "Remote dev", "address": sshtest.Address})
	if saved := s.until(store.HostUpdated); saved.InHandoff || field[store.Host](t, saved).Address != sshtest.Address {
		t.Errorf("saved = %+v %s", saved, saved.Payload)
	}
	for _, invalid := range []object{
		{"id": "", "name": "x", "address": "x"},
		{"id": "a b", "name": "x", "address": "x"},
		{"id": "x", "name": " ", "address": "x"},
		{"id": "x", "name": "x", "address": ""},
		{"id": "x", "name": "x", "address": "-oProxyCommand=true"},
		{"id": "x", "name": "x", "address": "a b"},
		{"id": "x", "name": "x", "address": "x", "scratchDir": "~/scratch"},
		{"id": "local", "name": "x", "address": "x"},
		{"id": "", "scratchDir": "~/scratch"},
		{"id": "", "worktreeCommand": []string{"git", "worktree"}},
		{"id": "", "repositoryCommand": []string{""}},
		{"id": "", "defaultConfig": nil},
		{"id": "", "defaultConfig": object{"modeId": 1}},
		{"id": "", "defaultConfig": object{"configOptions": object{"model": 1}}},
		{"id": "", "defaultConfig": object{"targets": object{"example": object{"configOptions": object{"model": 1}}}}},
	} {
		if status, _ := d.post("invalid", "host.save", invalid); status != http.StatusBadRequest {
			t.Errorf("%v = %d", invalid, status)
		}
	}
	if hosts := d.connect(0).bootstrap.Hosts; len(hosts) != 2 || hosts[1].ID != "remote-dev" {
		t.Errorf("hosts = %+v", hosts)
	}
	if status, _ := d.post("local", "host.remove", object{"id": ""}); status != http.StatusBadRequest {
		t.Errorf("removing the local host = %d", status)
	}
	d.command("host.remove", object{"id": "remote-dev"})
	if removed := s.until(store.HostRemoved); string(removed.Payload) != `{"id":"remote-dev"}` {
		t.Errorf("removed = %s", removed.Payload)
	}
	if status, _ := d.post("again", "host.remove", object{"id": "remote-dev"}); status != http.StatusBadRequest {
		t.Errorf("removing twice = %d", status)
	}
	if status, body := d.ask("pairing.info", nil); status != 200 || body != `{"data":{"configured":false,"hostName":"workstation","publicUrl":"","accessEnabled":false,"paired":false}}` {
		t.Errorf("pairing = %d %s", status, body)
	}
}

func TestPairingIsIssuedToTheLocalOperatorOnly(t *testing.T) {
	d := startDaemon(t, daemonOptions{publicURL: "https://chaldea.example.com"})
	if status, body := d.ask("pairing.info", object{}); status != 200 || !strings.Contains(body, `"configured":true`) {
		t.Errorf("info = %d %s", status, body)
	}
	if status, body := d.ask("pairing.issue", object{}); status != http.StatusForbidden || strings.Contains(body, "token=") {
		t.Errorf("issue = %d %s", status, body)
	}
}

func TestHostSettingsAreSymmetric(t *testing.T) {
	ssh := sshtest.Install(t)
	d := startDaemon(t, daemonOptions{ssh: ssh.Binary})
	s := d.connect(0)
	d.command("preferences.save", object{"key": "repositoryCommand", "value": []string{"echo", "/workspace/acme/legacy"}})
	d.command("host.save", object{"id": "devbox", "name": "Devbox", "address": sshtest.Address})
	s.until(store.HostUpdated)
	repositories := func(host string) string {
		t.Helper()
		status, body := d.ask("discovery.repos", object{"host": host})
		if status != http.StatusOK {
			t.Errorf("repositories = %d %s", status, body)
		}
		return body
	}
	for _, host := range []string{"", "devbox"} {
		if listed := repositories(host); !strings.Contains(listed, "acme/legacy") {
			t.Errorf("host %q lists %s", host, listed)
		}
		scratch := filepath.Join(t.TempDir(), "scratch")
		d.command("host.save", object{"id": host, "scratchDir": scratch, "repositoryCommand": []string{"echo", "/workspace/acme/own"}})
		d.command("host.save", object{"id": host, "defaultTarget": "example", "defaultConfig": object{"configOptions": object{"model": "large"}, "modeId": "code"}})
		s.until(store.HostUpdated)
		saved := field[store.Host](t, s.until(store.HostUpdated))
		if saved.ID != host || saved.ScratchDir != scratch || saved.DefaultTarget != "example" || string(saved.DefaultConfig) != `{"targets":{"example":{"configOptions":{"model":"large"},"modeId":"code"}}}` || saved.Local != (host == "") {
			t.Errorf("saved = %+v", saved)
		}
		if listed := repositories(host); !strings.Contains(listed, "acme/own") {
			t.Errorf("host %q lists %s", host, listed)
		}
		if created := d.createSession(s, object{"host": host}); created.Cwd != scratch {
			t.Errorf("host %q starts in %q", host, created.Cwd)
		}
	}
	if b := d.connect(0).bootstrap; b.ScratchDir != b.Hosts[0].ScratchDir {
		t.Errorf("bootstrap = %+v", b)
	}
}

func TestTargetsFollowTheirHosts(t *testing.T) {
	ssh := sshtest.Install(t)
	target := acptest.Target(t, "", acptest.LoadUnsupported)
	local, remote := target, target
	local.Hosts = []string{"local"}
	remote.Hosts = []string{"devbox"}
	remote.HostOverrides = map[string]config.TargetOverride{"devbox": {Env: map[string]string{acptest.ModelEnv: "large"}}}
	d := startDaemon(t, daemonOptions{ssh: ssh.Binary, targets: map[string]config.Target{"everywhere": target, "here": local, "there": remote}})
	s := d.connect(0)
	d.command("host.save", object{"id": "devbox", "name": "Devbox", "address": sshtest.Address})
	var listed []string
	for _, info := range s.bootstrap.Targets {
		listed = append(listed, info.ID)
	}
	catalog, err := json.Marshal(s.bootstrap.TargetCatalog)
	if err != nil {
		t.Fatal(err)
	}
	if want := `[{"id":"everywhere","hosts":[]},{"id":"here","hosts":[""]},{"id":"there","hosts":["devbox"]}]`; string(catalog) != want || !slices.Equal(listed, []string{"everywhere", "here"}) {
		t.Errorf("targets = %q, catalog = %s", listed, catalog)
	}
	for _, disabled := range []object{{"target": "there"}, {"target": "here", "host": "devbox"}} {
		if status, _ := d.post("disabled", "session.create", disabled); status != http.StatusBadRequest {
			t.Errorf("%v = %d", disabled, status)
		}
		if status, _ := d.ask("target.probe", disabled); status != http.StatusBadRequest {
			t.Errorf("probe of %v = %d", disabled, status)
		}
	}
	if status, body := d.ask("target.probe", object{"target": "there", "host": "devbox"}); status != http.StatusOK || !strings.Contains(body, `"currentValue":"large"`) {
		t.Errorf("probe = %d %s", status, body)
	}
}

func TestRemoteSessions(t *testing.T) {
	t.Setenv(config.DeviceTokenVariable, "generic-device-token")
	ssh := sshtest.Install(t)
	d := startDaemon(t, daemonOptions{ssh: ssh.Binary})
	s := d.connect(0)
	d.command("host.save", object{"id": "remote-dev", "name": "Remote dev", "address": sshtest.Address})
	parent := d.createSession(s, object{"host": "remote-dev"})
	if parent.Host != "remote-dev" || parent.Cwd != filepath.Join(ssh.Home, ".chaldea/scratch") {
		t.Fatalf("session = %+v", parent)
	}
	s.ready()
	d.command("session.prompt", prompt(parent.ID, "device token"))
	if reply := s.until(store.AgentMessage); !strings.Contains(string(reply.Payload), "device token inherited: false") {
		t.Errorf("agent reported %s", reply.Payload)
	}
	s.until(store.TurnCompleted)
	calls := ssh.Calls()
	agent := calls[len(calls)-1]
	if !slices.Equal(agent.Options[:3], []string{"-T", "-o", "BatchMode=yes"}) || !strings.Contains(agent.Command, "CHALDEA_FAKE_ACP=") || strings.Contains(agent.Command, config.DeviceTokenVariable) || agent.Environment[0] != "token=" {
		t.Errorf("agent call = %+v", agent)
	}

	d.command("session.prompt", prompt(parent.ID, "/handoff carry on"))
	recorded := field[store.Handoff](t, s.until(store.HandoffRecorded))
	s.until(store.TurnCompleted)
	if !strings.Contains(recorded.Summary, "history_read") || !strings.Contains(recorded.Summary, "device token") {
		t.Errorf("remote briefing = %s", recorded.Summary)
	}

	child := d.createSession(s, object{"target": "", "kind": "side", "parentId": parent.ID})
	for _, target := range []string{"", "example"} {
		if status, body := d.post("subagent"+target, "session.create", object{"target": target, "kind": "subagent", "parentId": parent.ID}); status != http.StatusBadRequest || !strings.Contains(body, "subagent") {
			t.Errorf("creating a subagent = %d %s", status, body)
		}
	}
	if child.Host != parent.Host || child.Cwd != parent.Cwd || child.Target != "example" {
		t.Errorf("child = %+v", child)
	}
	if status, _ := d.post("unknown", "session.create", object{"target": "example", "host": "unknown"}); status != http.StatusBadRequest {
		t.Errorf("unknown host = %d", status)
	}
}

func TestToolsReachLocalAndRemoteAgents(t *testing.T) {
	ssh := sshtest.Install(t)
	d := startDaemon(t, daemonOptions{ssh: ssh.Binary})
	s := d.connect(0)
	d.command("host.save", object{"id": "devbox", "name": "Devbox", "address": sshtest.Address})
	for _, host := range []string{"", "devbox"} {
		session := d.createSession(s, object{"host": host})
		if err := os.WriteFile(filepath.Join(session.Cwd, "notes.md"), []byte("# Notes on "+host), 0o600); err != nil {
			t.Fatal(err)
		}
		d.command("session.prompt", prompt(session.ID, `tool artifact_upsert {"kind":"markdown","title":"Notes","path":"notes.md"}`))
		registered := s.until(store.ArtifactRegistered)
		s.until(store.TurnCompleted)
		artifact := field[store.Artifact](t, registered)
		if status, body := d.ask("artifact.read", object{"sessionId": session.ID, "artifactId": artifact.ID}); registered.SessionID != session.ID || status != http.StatusOK || !strings.Contains(body, "# Notes on "+host) {
			t.Errorf("host %q registered %+v: %d %s", host, artifact, status, body)
		}
		d.command("session.prompt", prompt(session.ID, `tool subagent_spawn {"prompt":"hello"}`))
		child := s.created()
		if child.Host != host || child.ParentID != session.ID || child.Cwd != session.Cwd {
			t.Errorf("child = %+v", child)
		}
		s.untilMatch(func(event store.Event) bool {
			return event.SessionID == session.ID && event.Kind == store.TurnCompleted
		})
		if replies := d.history(session.ID, store.AgentMessage); !strings.Contains(string(replies[len(replies)-1].Payload), "echo: hello") {
			t.Errorf("reply = %s", replies[len(replies)-1].Payload)
		}
		d.command("session.prompt", prompt(session.ID, "own tool"))
		s.untilMatch(func(event store.Event) bool {
			return event.SessionID == session.ID && event.Kind == store.TurnCompleted
		})
		if replies := d.history(session.ID, store.AgentMessage); !strings.Contains(string(replies[len(replies)-1].Payload), `\"optionId\":\"once\"`) || len(d.history(session.ID, store.PermissionRequested)) != 0 {
			t.Errorf("own tool = %s", replies[len(replies)-1].Payload)
		}
	}
	var urls []string
	for _, m := range acptest.Journal(t, d.journal) {
		if m.Method != "session/new" {
			continue
		}
		var params struct {
			MCPServers []struct {
				Type    string              `json:"type"`
				Name    string              `json:"name"`
				URL     string              `json:"url"`
				Headers []map[string]string `json:"headers"`
			} `json:"mcpServers"`
		}
		if err := json.Unmarshal(m.Params, &params); err != nil {
			t.Fatal(err)
		}
		server := params.MCPServers[len(params.MCPServers)-1]
		if server.Name != "chaldea" || server.Type != "http" || len(server.Headers) != 1 || !strings.HasPrefix(server.Headers[0]["value"], "Bearer ") {
			t.Errorf("server = %+v", server)
		}
		urls = append(urls, server.URL)
	}
	remote := fmt.Sprintf("http://127.0.0.1:%d/mcp", ssh.RemotePort)
	if len(urls) != 4 || urls[0] == remote || urls[0] != urls[1] || urls[2] != remote || urls[3] != remote {
		t.Errorf("urls = %q", urls)
	}
}

func TestCreatedSessionsStayOnTheHostOfTheirCaller(t *testing.T) {
	ssh := sshtest.Install(t)
	d := startDaemon(t, daemonOptions{ssh: ssh.Binary})
	s := d.connect(0)
	d.command("host.save", object{"id": "devbox", "name": "Devbox", "address": sshtest.Address})
	caller := d.createSession(s, object{"host": "devbox"})
	d.command("session.prompt", prompt(caller.ID, `tool session_create {"prompt":"hello"}`))
	created := s.created()
	if created.Host != "devbox" || created.Kind != store.KindMain || created.ParentID != "" || created.Cwd != caller.Cwd || created.Target != caller.Target {
		t.Errorf("created = %+v", created)
	}
	completed := map[string]bool{}
	s.untilMatch(func(event store.Event) bool {
		completed[event.SessionID] = completed[event.SessionID] || event.Kind == store.TurnCompleted
		return completed[created.ID] && completed[caller.ID]
	})
	if replies := d.history(created.ID, store.AgentMessage); len(replies) != 1 || !strings.Contains(string(replies[0].Payload), "echo: hello") {
		t.Errorf("replies = %+v", replies)
	}
}

func TestRefusedForwardingLeavesTheSessionUsable(t *testing.T) {
	ssh := sshtest.Install(t)
	ssh.RefuseForwarding()
	d := startDaemon(t, daemonOptions{ssh: ssh.Binary})
	s := d.connect(0)
	d.command("host.save", object{"id": "devbox", "name": "Devbox", "address": sshtest.Address})
	id := d.createSession(s, object{"host": "devbox"}).ID
	d.command("session.prompt", prompt(id, "hello"))
	s.until(store.TurnCompleted)
	for _, m := range acptest.Journal(t, d.journal) {
		if m.Method == "session/new" && strings.Contains(string(m.Params), "Bearer") {
			t.Errorf("session/new = %s", m.Params)
		}
	}
}

func TestChildSessionsInheritTheWorkspace(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	parent := d.createSession(s, object{"additionalDirectories": []string{"/workspace/shared"}})
	if err := d.store.Update(t.Context(), func(tx *store.Tx) error {
		_, err := tx.CreateSession(store.Session{
			ID: "branched", Kind: store.KindMain, Target: "example", Cwd: t.TempDir(), Branch: "feature/x", AdditionalDirectories: parent.AdditionalDirectories,
			Status: store.StatusIdle, Lifecycle: store.LifecycleActive, Config: json.RawMessage(`{}`),
		})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	branched, _ := d.session("branched")
	child := d.createSession(s, object{"kind": "side", "parentId": "branched", "sessionId": "child-1"})
	if child.ID != "child-1" || child.Cwd != branched.Cwd || child.Branch != "feature/x" || !slices.Equal(child.AdditionalDirectories, []string{"/workspace/shared"}) {
		t.Errorf("child = %+v", child)
	}
	if narrowed := d.createSession(s, object{"kind": "side", "parentId": "branched", "additionalDirectories": []string{}}); len(narrowed.AdditionalDirectories) != 0 {
		t.Errorf("narrowed = %+v", narrowed)
	}
	for name, invalid := range map[string]object{
		"taken":     {"target": "example", "sessionId": "child-1"},
		"malformed": {"target": "example", "sessionId": "../x"},
	} {
		if status, _ := d.post(name, "session.create", invalid); status != http.StatusBadRequest {
			t.Errorf("%s id = %d", name, status)
		}
	}
}

func TestRemoteProbesDoNotReplaceLocalOnes(t *testing.T) {
	ssh := sshtest.Install(t)
	dataDir := t.TempDir()
	targets := map[string]config.Target{"example": {Command: "agent"}}
	local := filepath.Join(t.TempDir(), "bin")
	remote := filepath.Join(ssh.Home, "bin")
	fake := acptest.Target(t, "", acptest.LoadUnsupported)
	for directory, model := range map[string]string{local: "small", remote: "large"} {
		if err := os.Mkdir(directory, 0o700); err != nil {
			t.Fatal(err)
		}
		script := "#!/bin/sh\n"
		for name, value := range fake.Env {
			script += fmt.Sprintf("export %s='%s'\n", name, value)
		}
		script += fmt.Sprintf("export %s=%s\nexec '%s'\n", acptest.ModelEnv, model, fake.Command)
		if err := os.WriteFile(filepath.Join(directory, "agent"), []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	targets["example"] = config.Target{Command: "sh", Args: []string{"-c", `if [ -n "$REMOTE" ]; then exec "$HOME/bin/agent"; else exec "$0"; fi`, filepath.Join(local, "agent")}}

	d := startDaemon(t, daemonOptions{dataDir: dataDir, ssh: ssh.Binary, targets: targets})
	s := d.connect(0)
	d.command("host.save", object{"id": "remote-dev", "name": "Remote dev", "address": sshtest.Address})
	probe := func(d *daemon, host string) (acp.TargetInfo, map[string]any) {
		t.Helper()
		status, body := d.ask("target.probe", object{"host": host, "target": "example"})
		var answer struct {
			Data acp.TargetInfo `json:"data"`
		}
		if err := json.Unmarshal([]byte(body), &answer); err != nil || status != 200 {
			t.Fatalf("probe = %d %s", status, body)
		}
		return answer.Data, currentValues(t, acp.SessionConfig{ConfigOptions: answer.Data.ConfigOptions})
	}
	for range 2 {
		for host, model := range map[string]string{"": "small", "remote-dev": "large"} {
			if info, values := probe(d, host); info.Host != host || values["model"] != model {
				t.Errorf("host %q = %+v", host, info)
			}
		}
	}
	if targets := d.connect(0).bootstrap.Targets; len(targets) != 1 || targets[0].Host != "" || currentValues(t, acp.SessionConfig{ConfigOptions: targets[0].ConfigOptions})["model"] != "small" {
		t.Errorf("targets = %+v", targets)
	}
	probes := len(ssh.Calls())
	d.stop()

	second := startDaemon(t, daemonOptions{dataDir: dataDir, ssh: ssh.Binary, targets: targets})
	if _, values := probe(second, "remote-dev"); values["model"] != "large" || len(ssh.Calls()) != probes {
		t.Errorf("the remote projection was not restored: %v after %d calls", values, len(ssh.Calls())-probes)
	}
	second.command("host.save", object{"id": "remote-dev", "name": "Renamed", "address": sshtest.Address})
	if probe(second, "remote-dev"); len(ssh.Calls()) != probes {
		t.Error("renaming a host discarded its projections")
	}
	second.command("host.save", object{"id": "remote-dev", "name": "Moved", "address": "moved.example.test"})
	if probe(second, "remote-dev"); len(ssh.Calls()) == probes {
		t.Error("a moved host kept its projections")
	}
	s.socket.CloseNow()
}

const (
	exitFrame     = "\x00exit"
	replayedFrame = "\x00replayed"
)

type terminalClient struct {
	t      *testing.T
	socket *websocket.Conn
	seen   string
	exit   *int
}

func (d *daemon) attach(id string) *terminalClient {
	d.t.Helper()
	socket, _, err := websocket.Dial(d.t.Context(), d.url+"/ws/pty?terminal="+id, nil)
	if err != nil {
		d.t.Fatal(err)
	}
	d.t.Cleanup(func() { socket.CloseNow() })
	return &terminalClient{t: d.t, socket: socket}
}

func (c *terminalClient) until(marker string) string {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(c.t.Context(), waitTimeout)
	defer cancel()
	for {
		if before, after, found := strings.Cut(c.seen, marker); found {
			c.seen = after
			return before
		}
		kind, content, err := c.socket.Read(ctx)
		if err != nil {
			c.t.Fatalf("%q did not appear in %q: %v", marker, c.seen, err)
		}
		if kind == websocket.MessageBinary {
			c.seen += string(content)
			continue
		}
		var control terminalControl
		if err := json.Unmarshal(content, &control); err != nil || control.Type != "exit" && control.Type != "replayed" {
			c.t.Fatalf("control = %s", content)
		}
		if control.Type == "replayed" {
			c.seen += replayedFrame
			continue
		}
		c.exit = control.ExitCode
		if marker == exitFrame {
			return c.seen
		}
	}
}

func (c *terminalClient) send(kind websocket.MessageType, content string) {
	c.t.Helper()
	if err := c.socket.Write(c.t.Context(), kind, []byte(content)); err != nil {
		c.t.Fatal(err)
	}
}

func (s *stream) terminal(kind store.Kind) pty.Info {
	s.t.Helper()
	return field[struct {
		Terminal pty.Info `json:"terminal"`
	}](s.t, s.until(kind)).Terminal
}

func TestTerminalsOutliveTheirClients(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	t.Setenv("PS1", "$ ")
	t.Setenv(config.DeviceTokenVariable, "generic-device-token")
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	session := d.createSession(s, object{})
	d.concurrently(20, "open", "terminal.create", object{"sessionId": session.ID, "cols": 90, "rows": 30})
	opened := s.terminal(store.TerminalCreated)
	if opened.Title != "sh · scratch" || opened.Cols != 90 || !opened.Running || len(d.connect(0).bootstrap.Terminals) != 1 {
		t.Errorf("opened = %+v", opened)
	}
	first := d.attach(opened.ID)
	if replayed := first.until(replayedFrame); replayed != "" {
		t.Errorf("first client replayed %q", replayed)
	}
	first.send(websocket.MessageText, `{"type":"resize","cols":0,"rows":0}`)
	first.send(websocket.MessageText, `{"type":"resize","cols":120,"rows":36}`)
	first.send(websocket.MessageText, `not json`)
	first.send(websocket.MessageBinary, "printf '<%s|%s|%s|%s>\\n' \"$PWD\" \"$TERM\" \"$COLORTERM\" \"${CHALDEA_DEVICE_TOKEN-unset}\"; stty size; echo re-$((40+2))\n")
	if output := first.until("re-42"); !strings.Contains(output, fmt.Sprintf("<%s|xterm-256color|truecolor|unset>", session.Cwd)) || !strings.Contains(output, "36 120") {
		t.Errorf("output = %q", output)
	}
	first.socket.CloseNow()

	second := d.attach(opened.ID)
	if replayed := second.until(replayedFrame); !strings.Contains(replayed, "re-42") {
		t.Errorf("second client replayed %q", replayed)
	}
	second.send(websocket.MessageBinary, "echo live-$((1+1)); exit 3\n")
	second.until("live-2")
	second.until(exitFrame)
	if second.exit == nil || *second.exit != 3 {
		t.Errorf("exit = %v", second.exit)
	}
	if exited := s.terminal(store.TerminalUpdated); exited.Running || *exited.ExitCode != 3 {
		t.Errorf("exited = %+v", exited)
	}
	late := d.attach(opened.ID)
	if replayed := late.until(exitFrame); !strings.Contains(replayed, "live-2") {
		t.Errorf("replayed = %q", replayed)
	}
	d.concurrently(20, "close", "terminal.close", object{"terminalId": opened.ID})
	if closed := s.until(store.TerminalClosed); closed.InHandoff || !strings.Contains(string(closed.Payload), opened.ID) {
		t.Errorf("closed = %s", closed.Payload)
	}
	response, err := http.Get(d.url + "/ws/pty?terminal=" + opened.ID)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Errorf("closed terminal = %d", response.StatusCode)
	}
	if status, _ := d.post("again", "terminal.close", object{"terminalId": opened.ID}); status != http.StatusNotFound {
		t.Errorf("closing twice = %d", status)
	}
	if transcript := d.query("session.transcript", object{"sessionId": session.ID}); strings.Contains(string(transcript.Data), "terminal/") {
		t.Errorf("transcript = %s", transcript.Data)
	}
}

func TestUnreadPasteKeepsTheConnectionResponsive(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("terminal.create", object{"sessionId": d.createSession(s, object{}).ID})
	id := s.terminal(store.TerminalCreated).ID
	client := d.attach(id)
	client.send(websocket.MessageBinary, "echo armed-$((1+1)); sleep 600\n")
	client.until("armed-2")
	client.send(websocket.MessageBinary, strings.Repeat("ignored line\n", 64<<10/13))
	client.send(websocket.MessageText, `{"type":"resize","cols":101,"rows":31}`)
	reading, stop := context.WithTimeout(t.Context(), waitTimeout)
	defer stop()
	go func() {
		for {
			if _, _, err := client.socket.Read(reading); err != nil {
				return
			}
		}
	}()
	if err := client.socket.Ping(reading); err != nil {
		t.Fatalf("ping = %v", err)
	}
	terminal, err := d.dispatcher.Terminals.Get(id)
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(waitTimeout / 3); terminal.Info().Size != (pty.Size{Cols: 101, Rows: 31}); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("size = %+v", terminal.Info().Size)
		}
	}
}

func TestQueriesAreAnsweredOnce(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("terminal.create", object{"sessionId": d.createSession(s, object{}).ID})
	id := s.terminal(store.TerminalCreated).ID
	first := d.attach(id)
	first.until(replayedFrame)
	second := d.attach(id)
	second.until(replayedFrame)
	first.send(websocket.MessageBinary, "stty -echo; echo ready-$((1+1)); cat\n")
	first.until("ready-2")
	second.until("ready-2")
	second.send(websocket.MessageText, `{"type":"reply","data":"duplicate\n"}`)
	second.send(websocket.MessageBinary, "typed\n")
	first.until("typed")
	first.send(websocket.MessageText, `{"type":"reply","data":"answer\n"}`)
	if output := second.until("answer"); strings.Contains(output, "duplicate") {
		t.Errorf("both clients answered: %q", output)
	}
	first.socket.CloseNow()
	for deadline := time.Now().Add(waitTimeout); !strings.Contains(second.seen, "successor"); {
		if time.Now().After(deadline) {
			t.Fatal("the remaining client never became the responder")
		}
		second.send(websocket.MessageText, `{"type":"reply","data":"successor\n"}`)
		second.send(websocket.MessageBinary, "marker\n")
		second.seen = second.until("marker")
	}
}

func TestTerminalIsNotOpenedForASessionArchivedMeanwhile(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	id := d.createSession(s, object{}).ID
	terminals := d.dispatcher.Terminals
	terminals.announcing.Lock()
	created := make(chan int, 1)
	go func() {
		status, _ := d.post("late", "terminal.create", object{"sessionId": id})
		created <- status
	}()
	if err := d.dispatcher.Manager.SetLifecycle(t.Context(), "archive", id, store.LifecycleArchived); err != nil {
		t.Error(err)
	}
	select {
	case status := <-created:
		t.Errorf("creation did not wait: %d", status)
	case <-time.After(50 * time.Millisecond):
	}
	terminals.announcing.Unlock()
	if status := <-created; status != http.StatusBadRequest || len(terminals.List()) != 0 {
		t.Errorf("create = %d, terminals = %+v", status, terminals.List())
	}
}

func TestArchivingClosesTerminals(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	id := d.createSession(s, object{}).ID
	for _, title := range []string{"build", "logs"} {
		d.command("terminal.create", object{"sessionId": id, "title": title})
		if opened := s.terminal(store.TerminalCreated); opened.Title != title || opened.Cols != 80 || opened.Rows != 24 {
			t.Errorf("opened = %+v", opened)
		}
	}
	if status, body := d.ask("terminal.list", object{"sessionId": id}); status != 200 || strings.Count(body, `"running":true`) != 2 {
		t.Errorf("list = %d %s", status, body)
	}
	d.command("session.lifecycle.set", object{"sessionId": id, "lifecycle": "archived"})
	s.until(store.TerminalClosed)
	s.until(store.TerminalClosed)
	if status, body := d.ask("terminal.list", object{}); status != 200 || body != `{"data":{"terminals":[]}}` {
		t.Errorf("list = %d %s", status, body)
	}
	if status, _ := d.post("archived", "terminal.create", object{"sessionId": id}); status != http.StatusBadRequest {
		t.Errorf("terminal of an archived session = %d", status)
	}
}

func TestRemoteTerminal(t *testing.T) {
	t.Setenv(config.DeviceTokenVariable, "generic-device-token")
	ssh := sshtest.Install(t)
	d := startDaemon(t, daemonOptions{ssh: ssh.Binary})
	s := d.connect(0)
	d.command("host.save", object{"id": "remote-dev", "name": "Remote dev", "address": sshtest.Address})
	session := d.createSession(s, object{"host": "remote-dev"})
	d.command("terminal.create", object{"sessionId": session.ID})
	opened := s.terminal(store.TerminalCreated)
	if opened.Title != "ssh · Remote dev" {
		t.Errorf("title = %q", opened.Title)
	}
	terminal := d.attach(opened.ID)
	terminal.send(websocket.MessageBinary, "echo \"<$PWD|$TERM|$REMOTE|${CHALDEA_DEVICE_TOKEN-unset}>\"; tty; echo re-$((40+2))\n")
	if output := terminal.until("re-42"); !strings.Contains(output, "<"+session.Cwd+"|xterm-256color|1|unset>") || !strings.Contains(output, "/dev/") {
		t.Errorf("output = %q", output)
	}
	var shell sshtest.Call
	for _, call := range ssh.Calls() {
		if slices.Equal(call.Options, []string{"-tt"}) {
			shell = call
		}
	}
	if !strings.HasSuffix(shell.Command, `exec "${SHELL:-/bin/sh}" -l'`) || !strings.HasPrefix(shell.Command, "exec /bin/sh -c 'cd -- ") || shell.Environment[0] != "token=" {
		t.Errorf("shell call = %+v", shell)
	}
}

func TestCleanExitClosesTheTerminal(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	session := d.createSession(s, object{}).ID
	d.command("terminal.create", object{"sessionId": session})
	opened := s.terminal(store.TerminalCreated)
	client := d.attach(opened.ID)
	client.send(websocket.MessageBinary, "exit 0\n")
	client.until(exitFrame)
	closed := field[struct {
		TerminalID string `json:"terminalId"`
		SessionID  string `json:"sessionId"`
		ExitCode   *int   `json:"exitCode"`
	}](t, s.until(store.TerminalClosed))
	if closed.TerminalID != opened.ID || closed.SessionID != session || closed.ExitCode == nil || *closed.ExitCode != 0 {
		t.Errorf("closed = %+v", closed)
	}
	if slices.Contains(kinds(s.events), store.TerminalUpdated) || len(d.dispatcher.Terminals.List()) != 0 {
		t.Errorf("events = %v, terminals = %+v", kinds(s.events), d.dispatcher.Terminals.List())
	}
}

func TestSessionsStartWithTheirHostDefaults(t *testing.T) {
	ssh := sshtest.Install(t)
	target := acptest.Target(t, "", acptest.LoadUnsupported)
	local := target
	local.Hosts = []string{"local"}
	d := startDaemon(t, daemonOptions{ssh: ssh.Binary, targets: map[string]config.Target{"alpha": local, "beta": target, "gamma": target}})
	s := d.connect(0)
	d.command("host.save", object{"id": "devbox", "name": "Devbox", "address": sshtest.Address, "defaultTarget": "gamma", "defaultConfig": object{"configOptions": object{"model": "large"}, "modeId": "code"}})
	create := func(payload object) (store.Session, acp.SessionConfig) {
		t.Helper()
		d.command("session.create", payload)
		return d.session(s.created().ID)
	}
	for name, tt := range map[string]struct {
		payload object
		target  string
		model   string
		mode    string
	}{
		"first enabled": {object{}, "alpha", "", ""},
		"defaults":      {object{"host": "devbox"}, "gamma", `"large"`, "code"},
		"other target":  {object{"host": "devbox", "target": "beta"}, "beta", "", ""},
		"own options":   {object{"host": "devbox", "configOptions": object{"model": "small"}}, "gamma", `"small"`, ""},
		"no options":    {object{"host": "devbox", "configOptions": object{}}, "gamma", "", ""},
	} {
		session, cfg := create(tt.payload)
		if session.Target != tt.target || string(cfg.Selections["model"]) != tt.model || cfg.SelectedModeID != tt.mode {
			t.Errorf("%s: target = %q, config = %+v", name, session.Target, cfg)
		}
	}
	chosen, _ := create(object{"host": "devbox", "target": "gamma", "configOptions": object{"effort": "high"}, "modeId": "ask"})
	for name, tt := range map[string]struct {
		payload object
		effort  string
		mode    string
	}{
		"same target":  {object{"target": "gamma"}, `"high"`, "ask"},
		"no target":    {object{}, `"high"`, "ask"},
		"own mode":     {object{"modeId": "code"}, "", "code"},
		"other target": {object{"target": "beta"}, "", ""},
	} {
		tt.payload["kind"], tt.payload["parentId"] = "side", chosen.ID
		if _, cfg := create(tt.payload); string(cfg.Selections["effort"]) != tt.effort || cfg.SelectedModeID != tt.mode {
			t.Errorf("%s side chat = %+v", name, cfg)
		}
	}
	parent, _ := create(object{"host": "devbox", "target": "beta"})
	if child, cfg := create(object{"kind": "side", "parentId": parent.ID}); child.Target != "beta" || len(cfg.Selections) != 0 {
		t.Errorf("child = %+v, %+v", child, cfg)
	}
	d.command("host.save", object{"id": "devbox", "defaultTarget": "beta"})
	if session, cfg := create(object{"host": "devbox", "target": "gamma"}); string(cfg.Selections["model"]) != `"large"` || cfg.SelectedModeID != "code" {
		t.Errorf("another default target moved the defaults of %q: %+v", session.Target, cfg)
	}
	for target, defaults := range map[string]object{"beta": {"configOptions": object{"model": "small"}}, "gamma": {"modeId": "ask"}} {
		d.command("host.save", object{"id": "devbox", "defaultConfig": object{"targets": object{target: defaults}}})
	}
	for target, want := range map[string]string{"beta": `"small" `, "gamma": " ask"} {
		if _, cfg := create(object{"host": "devbox", "target": target}); string(cfg.Selections["model"])+" "+cfg.SelectedModeID != want {
			t.Errorf("%s = %+v", target, cfg)
		}
	}
	d.command("host.save", object{"id": "devbox", "defaultTarget": "alpha", "defaultConfig": object{"targets": object{"beta": object{}}}})
	if hosts := d.connect(0).bootstrap.Hosts; string(hosts[1].DefaultConfig) != `{"targets":{"beta":{},"gamma":{"modeId":"ask"}}}` {
		t.Errorf("defaults = %s", hosts[1].DefaultConfig)
	}
	if session, cfg := create(object{"host": "devbox"}); session.Target != "beta" || len(cfg.Selections) != 0 {
		t.Errorf("a disabled default started %q with %+v", session.Target, cfg)
	}
}

func TestSideChatsReceiveTheirParentsContextOnce(t *testing.T) {
	journal := filepath.Join(t.TempDir(), "journal")
	d := startDaemon(t, daemonOptions{targets: handoffTargets(t, journal)})
	d.journal = journal
	s := d.connect(0)
	parent := d.createSession(s, object{}).ID
	early := d.createSession(s, object{"kind": "side", "parentId": parent}).ID
	d.command("session.prompt", prompt(early, "nothing yet"))
	s.until(store.TurnCompleted)
	if sent := d.sent(); sent[len(sent)-1] != "nothing yet" || len(d.history(early, store.HandoffRecorded)) != 0 {
		t.Errorf("an empty parent briefed its side chat: %q", sent)
	}
	d.command("session.prompt", prompt(parent, "remember the walrus"))
	s.until(store.TurnCompleted)

	opened := len(d.methods())
	side := d.createSession(s, object{"kind": "side", "parentId": parent, "target": "missing"})
	if side.PendingHandoffSession != parent || side.PendingHandoffFrom != "example" || len(d.history(side.ID, store.TurnStarted)) != 0 {
		t.Errorf("side = %+v", side)
	}
	d.command("session.prompt", prompt(side.ID, "lost"))
	s.until(store.TurnFailed)
	d.command("session.target.set", object{"sessionId": side.ID, "target": "example"})
	if stored, _ := d.session(side.ID); stored.PendingHandoffSession != parent || len(d.methods()) != opened {
		t.Errorf("an undelivered briefing was dropped or an agent was started: %+v, %q", stored, d.methods()[opened:])
	}
	d.command("session.prompt", prompt(side.ID, "what animal?"))
	s.until(store.TurnCompleted)
	sent := d.sent()
	briefed := sent[len(sent)-1]
	for _, wanted := range []string{"remember the walrus", "history_search", parent, "what animal?"} {
		if !strings.Contains(briefed, wanted) {
			t.Errorf("the side chat did not receive %q in %q", wanted, briefed)
		}
	}
	recorded := d.history(side.ID, store.HandoffRecorded)
	if last := field[store.Handoff](t, recorded[len(recorded)-1]); last.FromSession != parent || last.Turns != 1 {
		t.Errorf("handoff = %+v", last)
	}
	d.command("session.prompt", prompt(side.ID, "again"))
	s.until(store.TurnCompleted)
	if sent := d.sent(); sent[len(sent)-1] != "again" {
		t.Errorf("the briefing was repeated: %q", sent[len(sent)-1])
	}

	discarded := d.createSession(s, object{"kind": "side", "parentId": parent}).ID
	d.command("session.lifecycle.set", object{"sessionId": discarded, "lifecycle": "archived"})
	if stored, _ := d.session(discarded); stored.Lifecycle != store.LifecycleArchived || stored.ACPSessionID != "" {
		t.Errorf("discarded = %+v", stored)
	}
}
