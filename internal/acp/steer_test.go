package acp

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/store"
)

func (f *fixture) steer(requestID, text string) {
	f.t.Helper()
	if err := f.Steer(f.t.Context(), requestID, f.id, "", store.TextPrompt(text)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) untilStreamed() {
	f.t.Helper()
	select {
	case <-f.live:
	case <-time.After(waitTimeout):
		f.t.Fatal("nothing was streamed")
	}
}

func (f *fixture) conversationOf(turns int) []string {
	f.t.Helper()
	var said []string
	for turns > 0 {
		event := f.next()
		switch event.Kind {
		case store.TurnStarted:
			said = append(said, "turn")
		case store.UserMessage:
			var prompt store.Prompt
			decode(f.t, event, &prompt)
			said = append(said, "user: "+prompt.Summary())
		case store.AgentMessage:
			said = append(said, "agent: "+textOf(f.t, event.Payload).Content.Text)
		case store.TurnCompleted, store.TurnFailed:
			turns--
		}
	}
	return said
}

func (f *fixture) next() store.Event {
	f.t.Helper()
	select {
	case event := <-f.events:
		return event
	case <-time.After(waitTimeout):
		f.t.Fatal("no event")
		return store.Event{}
	}
}

func (f *fixture) queued() int {
	f.t.Helper()
	snapshot, err := f.Store.Snapshot(f.t.Context())
	if err != nil {
		f.t.Fatal(err)
	}
	return len(snapshot.Queues[f.id])
}

func TestSteeringJoinsTheRunningTurn(t *testing.T) {
	for _, tt := range []struct {
		profile, prompt string
		turns           int
		want            []string
		cancels         int
	}{
		{acptest.Claude, "steerable", 1, []string{"turn", "user: steerable", "agent: before", "user: join", "agent:  after join"}, 0},
		{acptest.Codex, "steerable once idle", 2, []string{"turn", "user: steerable once idle", "agent: before after join", "turn", "user: join", "agent: echo: join"}, 0},
		{acptest.Antigravity, "steerable", 1, []string{"turn", "user: steerable", "agent: before", "user: join", "agent: after join"}, 0},
		{"", "steerable", 2, []string{"turn", "user: steerable", "agent: before", "turn", "user: join", "agent: echo: join"}, 1},
	} {
		t.Run(tt.profile, func(t *testing.T) {
			f := openSession(t, time.Hour, acptest.ProfileEnv, tt.profile)
			f.prompt("prompt", tt.prompt)
			f.untilStreamed()
			f.steer("steer", "join")
			if said := f.conversationOf(tt.turns); !slices.Equal(said, tt.want) {
				t.Errorf("said %q, want %q", said, tt.want)
			}
			if cancels := f.received("session/cancel"); cancels != tt.cancels || f.queued() != 0 {
				t.Errorf("cancelled %d times with %d waiting", cancels, f.queued())
			}
		})
	}
}

func TestSteeringWaitsForAnOpenRequest(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Antigravity)
	f.prompt("prompt", "guarded")
	var requested struct {
		PermissionID string `json:"permissionId"`
	}
	decode(t, f.until(store.PermissionRequested), &requested)
	f.steer("steer", "join")
	f.steer("another", "also")
	time.Sleep(20 * time.Millisecond)
	if sent := f.received("session/prompt"); sent != 1 || f.queued() != 2 {
		t.Errorf("%d prompts were sent with %d waiting", sent, f.queued())
	}
	if err := f.changeQueued("also", "kept"); err != nil {
		t.Fatal(err)
	}
	if err := f.Respond(t.Context(), "respond", f.id, requested.PermissionID, "allow"); err != nil {
		t.Fatal(err)
	}
	said := f.conversationOf(1)
	joined, kept := slices.Index(said, "user: join"), slices.Index(said, "user: kept")
	if joined < 0 || kept < joined || f.queued() != 0 || f.received("session/cancel") != 0 {
		t.Errorf("said %q with %d waiting", said, f.queued())
	}
}

func TestADeliveredMessageLeavesTheQueueDuringASlowTool(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Antigravity)
	f.prompt("prompt", "slow tool")
	f.until(store.ToolCall)
	f.steer("steer", "join")
	var prompt store.Prompt
	decode(t, f.until(store.UserMessage), &prompt)
	if prompt.Summary() != "join" || f.queued() != 0 || f.status() != store.StatusWorking {
		t.Errorf("recorded %q with %d waiting while %s", prompt.Summary(), f.queued(), f.status())
	}
	f.eventually("sending the message", func() bool { return f.received("session/prompt") == 2 })
	transcript, err := f.Transcript(t.Context(), f.id, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if text, err := transcript.Text(); err != nil || text != "User:\nslow tool\n\nTool: make\n\nUser:\njoin" {
		t.Errorf("transcript = %q, %v", text, err)
	}
	if err := f.Cancel(t.Context(), "cancel", f.id); err != nil {
		t.Fatal(err)
	}
	f.untilCancelled()
}

func (f *fixture) queueUpdatesUntil(turns int) (updates []int) {
	f.t.Helper()
	for turns > 0 {
		event := f.next()
		switch event.Kind {
		case store.QueueUpdated:
			var queue struct {
				Items []store.QueueItem `json:"items"`
			}
			decode(f.t, event, &queue)
			updates = append(updates, len(queue.Items))
		case store.TurnCompleted, store.TurnFailed:
			turns--
		}
	}
	return updates
}

func TestASteeredMessageNeverWaitsInTheQueue(t *testing.T) {
	for _, profile := range []string{acptest.Claude, acptest.Codex} {
		f := openSession(t, time.Hour, acptest.ProfileEnv, profile)
		f.prompt("prompt", "hold steering")
		f.untilStreamed()
		if err := f.Enqueue(t.Context(), "queue", f.id, store.TextPrompt("promoted")); err != nil {
			t.Fatal(err)
		}
		snapshot, err := f.Store.Snapshot(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		promoted := snapshot.Queues[f.id][0].ID
		for _, requestID := range []string{"promote", "again"} {
			if err := f.Steer(t.Context(), requestID, f.id, promoted, store.Prompt{}); err != nil {
				t.Errorf("%s: %v", requestID, err)
			}
		}
		if err := f.RemoveQueued(t.Context(), "remove", f.id, promoted); !errors.Is(err, ErrInvalid) || f.queued() != 0 {
			t.Errorf("a claimed message was removed: %v", err)
		}
		f.eventually("sending the message", func() bool { return f.received(steeringMethod) == 1 })
		f.steer("steer", "direct")
		if f.queued() != 0 {
			t.Errorf("%d messages wait", f.queued())
		}
		if updates := f.queueUpdatesUntil(1); !slices.Equal(updates, []int{1, 0}) {
			t.Errorf("%s: the queue went through %v", profile, updates)
		}
		transcript, err := f.Transcript(t.Context(), f.id, 0, 10)
		if err != nil {
			t.Fatal(err)
		}
		if text, err := transcript.Text(); err != nil || text != "User:\nhold steering\n\nAssistant:\nbefore\n\nUser:\npromoted\n\nUser:\ndirect" {
			t.Errorf("transcript = %q, %v", text, err)
		}
	}
}

func TestARefusedMessageStartsTheNextTurn(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Codex)
	f.prompt("prompt", "steerable once idle")
	f.untilStreamed()
	if err := f.Enqueue(t.Context(), "queue", f.id, store.TextPrompt("later")); err != nil {
		t.Fatal(err)
	}
	f.steer("steer", "join")
	if updates := f.queueUpdatesUntil(3); !slices.Equal(updates, []int{1, 2, 1, 0}) {
		t.Errorf("the queue went through %v", updates)
	}
	snapshot, err := f.Transcript(t.Context(), f.id, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	text, err := snapshot.Text()
	if err != nil || !strings.HasSuffix(text, "User:\njoin\n\nAssistant:\necho: join\n\nUser:\nlater\n\nAssistant:\necho: later") {
		t.Errorf("transcript = %q, %v", text, err)
	}
}

func TestAWaitingMessageLeavesTheQueueWhenItIsClaimed(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Antigravity)
	f.prompt("prompt", "guarded")
	var requested struct {
		PermissionID string `json:"permissionId"`
	}
	decode(t, f.until(store.PermissionRequested), &requested)
	f.steer("steer", "join")
	if f.queued() != 1 {
		t.Errorf("%d messages wait", f.queued())
	}
	if err := f.Respond(t.Context(), "respond", f.id, requested.PermissionID, "allow"); err != nil {
		t.Fatal(err)
	}
	var order []store.Kind
	for len(order) == 0 || order[len(order)-1] != store.UserMessage {
		if event := f.next(); event.Kind == store.QueueUpdated || event.Kind == store.UserMessage {
			order = append(order, event.Kind)
		}
	}
	if !slices.Equal(order, []store.Kind{store.QueueUpdated, store.QueueUpdated, store.UserMessage}) || f.queued() != 0 {
		t.Errorf("events = %v with %d waiting", order, f.queued())
	}
}

func TestAWaitingMessageCanBeSteeredAgainOrWithdrawn(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Antigravity)
	f.prompt("prompt", "guarded")
	var requested struct {
		PermissionID string `json:"permissionId"`
	}
	decode(t, f.until(store.PermissionRequested), &requested)
	f.steer("first", "withdrawn")
	f.steer("second", "join")
	snapshot, err := f.Store.Snapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	waiting := snapshot.Queues[f.id]
	for _, item := range waiting {
		if err := f.Steer(t.Context(), "again "+item.ID, f.id, item.ID, store.Prompt{}); err != nil {
			t.Errorf("steering a waiting message again: %v", err)
		}
	}
	if err := f.RemoveQueued(t.Context(), "remove", f.id, waiting[0].ID); err != nil {
		t.Fatal(err)
	}
	if f.queued() != 1 || f.received("session/prompt") != 1 {
		t.Errorf("%d waiting after %d prompts", f.queued(), f.received("session/prompt"))
	}
	if err := f.Respond(t.Context(), "respond", f.id, requested.PermissionID, "allow"); err != nil {
		t.Fatal(err)
	}
	if said := f.conversationOf(1); !slices.Contains(said, "user: join") || slices.Contains(said, "user: withdrawn") {
		t.Errorf("said %q", said)
	}
}

func (f *fixture) changeQueued(from, to string) error {
	snapshot, err := f.Store.Snapshot(f.t.Context())
	if err != nil {
		return err
	}
	for _, item := range snapshot.Queues[f.id] {
		if item.Prompt.Summary() == from {
			return f.UpdateQueued(f.t.Context(), "update", f.id, item.ID, store.TextPrompt(to))
		}
	}
	return errors.New("the message is not waiting")
}

func TestStoppingKeepsDeliveredMessages(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Antigravity)
	f.prompt("prompt", "wait")
	f.untilStreamed()
	c := f.conversation(f.id)
	c.mu.Lock()
	c.turn.steers = []*steer{
		{item: store.QueueItem{ID: "written", Prompt: store.TextPrompt("delivered")}, sent: true, written: true},
		{item: store.QueueItem{ID: "claimed", Prompt: store.TextPrompt("withheld")}, sent: true},
	}
	c.mu.Unlock()
	if err := f.Enqueue(t.Context(), "queue", f.id, store.TextPrompt("later")); err != nil {
		t.Fatal(err)
	}
	if err := f.Cancel(t.Context(), "cancel", f.id); err != nil {
		t.Fatal(err)
	}
	if said := f.conversationOf(1); !slices.Contains(said, "user: delivered") || slices.Contains(said, "user: withheld") {
		t.Errorf("said %q", said)
	}
	snapshot, err := f.Store.Snapshot(t.Context())
	if draft := string(snapshot.Drafts["session:"+f.id]); err != nil || !strings.Contains(draft, `withheld\n\nlater`) || strings.Contains(draft, "delivered") {
		t.Errorf("draft = %s, %v", draft, err)
	}
}

func TestSessionsAreClosedPolitely(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Claude)
	if err := f.SetLifecycle(t.Context(), "archive", f.id, store.LifecycleArchived); err != nil {
		t.Fatal(err)
	}
	f.eventually("closing the session", func() bool { return f.received("session/close") == 1 })
	f.eventually("stopping the agent", f.exited)
}

func TestColdResumeKeepsDependentSelections(t *testing.T) {
	env := []string{acptest.ProfileEnv, acptest.Claude}
	first := openSession(t, time.Hour, env...)
	for id, value := range map[string]string{"model": "small", "effort": "persistent"} {
		if err := first.SetConfigOption(t.Context(), id, first.id, id, text(t, value)); err != nil {
			t.Fatal(err)
		}
	}
	first.eventually("choosing an effort", func() bool { return first.values()["effort"] == "persistent" })
	f := first.reopened(env...)
	f.prompt("prompt", "hello")
	f.until(store.TurnCompleted)
	if values := f.values(); values["model"] != "small" || values["effort"] != "persistent" {
		t.Errorf("values = %v", values)
	}
	var resumed []string
	for _, m := range acptest.Journal(t, f.journal) {
		if m.Method == "session/resume" {
			resumed = []string{}
		} else if resumed != nil && m.Method != "" {
			var params struct {
				ConfigID string `json:"configId"`
			}
			if err := json.Unmarshal(m.Params, &params); err != nil {
				t.Fatal(err)
			}
			resumed = append(resumed, m.Method+" "+params.ConfigID)
		}
	}
	if want := []string{"session/set_config_option model", "session/set_config_option effort", "session/prompt "}; !slices.Equal(resumed, want) {
		t.Errorf("after resuming the agent received %q", resumed)
	}
}

func (f *fixture) values() map[string]string {
	f.t.Helper()
	_, cfg, err := f.conversation(f.id).settings(f.t.Context())
	if err != nil {
		f.t.Fatal(err)
	}
	values, _ := f.offered(newTargetInfo(example, projection{ConfigOptions: cfg.ConfigOptions}))
	return values
}

func TestSelectionsAreAppliedInDependencyOrder(t *testing.T) {
	cfg := SessionConfig{
		ConfigOptions: []json.RawMessage{
			json.RawMessage(`{"id":"mode","category":"mode","currentValue":"ask","options":[{"value":"plan"}]}`),
			json.RawMessage(`{"id":"fast-mode","type":"boolean","currentValue":false}`),
			json.RawMessage(`{"id":"effort","category":"thought_level","currentValue":"low","options":[{"value":"high"}]}`),
			json.RawMessage(`{"id":"pick","category":"model","currentValue":"small","options":[{"value":"large"}]}`),
		},
		Modes:          &Modes{CurrentModeID: "ask", AvailableModes: json.RawMessage(`[{"id":"code"}]`)},
		SelectedModeID: "code",
		Selections:     map[string]json.RawMessage{"mode": text(t, "plan"), "fast-mode": json.RawMessage(`true`), "effort": text(t, "high"), "pick": text(t, "large")},
	}
	attempted := map[selectionKey]bool{}
	var order []string
	for wanted, ok := cfg.next(attempted); ok; wanted, ok = cfg.next(attempted) {
		attempted[wanted.key()] = true
		order = append(order, wanted.configID)
	}
	if want := []string{"pick", "fast-mode", "effort", "mode", modeSelection}; !slices.Equal(order, want) {
		t.Errorf("order = %q", order)
	}
}

func TestFinishSelectionsKeepsUnattemptedConcurrentChoice(t *testing.T) {
	f := openSession(t, time.Hour)
	c := f.conversation(f.id)
	l := c.connected()
	c.mu.Lock()
	err := c.record(func(e *editor) error {
		e.config.Selections["model"] = text(t, "unavailable")
		return nil
	})
	c.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	done, err := c.finishSelections(l, map[selectionKey]bool{})
	if err != nil {
		t.Fatal(err)
	}
	if done {
		t.Fatal("finishSelections completed while an unattempted model selection remained")
	}
	if err := c.applySelections(t.Context(), l); err != nil {
		t.Fatal(err)
	}
	var rejected store.Event
	for {
		event := f.next()
		if event.Kind == store.ConfigUpdated && strings.Contains(string(event.Payload), "value is unavailable") {
			rejected = event
			break
		}
	}
	if strings.Contains(string(rejected.Payload), `"unavailable"`) {
		t.Errorf("rejected selection remained in payload: %s", rejected.Payload)
	}
}

func TestASettingResponseOutranksAnEarlierUpdate(t *testing.T) {
	f := openSession(t, time.Hour)
	c := f.conversation(f.id)
	options := func(model string, fast bool) string {
		return fmt.Sprintf(`[{"id":"model","type":"select","currentValue":%q,"options":[{"value":"small"},{"value":"large"}]},{"id":"fast_mode","type":"boolean","currentValue":%t}]`, model, fast)
	}
	chosen := selection{configID: "model", value: text(t, "large")}
	c.mu.Lock()
	c.choosing++
	err := c.record(func(e *editor) error {
		e.config.Selections["model"] = chosen.value
		return nil
	})
	c.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	f.update(`{"sessionUpdate":"config_option_update","configOptions":` + options("small", true) + `}`)
	if err := c.connected().selected(chosen, json.RawMessage(`{"configOptions":`+options("large", true)+`}`)); err != nil {
		t.Fatal(err)
	}
	c.chosen()
	cfg := f.session().current()
	if scalar(cfg.Selections["model"]) != "large" || f.values()["model"] != "large" {
		t.Errorf("selections = %s, values = %v", cfg.Selections, f.values())
	}
}

func TestProbesLeaveNoSessionsBehind(t *testing.T) {
	for _, tt := range []struct {
		profile   string
		baseline  string
		farewell  string
		ephemeral bool
	}{
		{acptest.Claude, "session/options", "session/delete", false},
		{acptest.Codex, "session/options", "session/close", true},
		{acptest.Antigravity, "session/new", "session/close", false},
	} {
		t.Run(tt.profile, func(t *testing.T) {
			f := openManager(t, t.TempDir(), acptest.ProfileEnv, tt.profile)
			f.MCPServers = []json.RawMessage{json.RawMessage(`{"name":"docs","command":"docs-server"}`)}
			f.probe(nil)
			if f.received(tt.baseline) != 1 || tt.baseline == "session/options" && f.received("session/new") != 0 {
				t.Errorf("the baseline was not read with %s", tt.baseline)
			}
			f.probe(map[string]string{"model": "large"})
			f.probe(map[string]string{"model": "large", "effort": "high"})
			f.Close()
			for _, m := range acptest.Journal(t, f.journal) {
				if m.Method == "session/new" && (!strings.Contains(string(m.Params), `"mcpServers":[]`) || strings.Contains(string(m.Params), `{"codex":{"ephemeral":true}}`) != tt.ephemeral) {
					t.Errorf("session/new = %s", m.Params)
				}
			}
			if f.received("session/new") != 1 || f.received(tt.farewell) != 1 {
				t.Errorf("opened %d sessions and ended %d", f.received("session/new"), f.received(tt.farewell))
			}
		})
	}
}

func TestUnfinishedCodeIsNotSplitByATool(t *testing.T) {
	for _, tt := range []struct {
		text   string
		inside bool
	}{
		{"```go\nx", true}, {"```go\nx\n```\n", false}, {"~~~\n```\n", true}, {"````\n```\n", true}, {"text ``` x", false},
		{"```\n```js\n", true}, {"    ```\n", false}, {"```a`b\n", false}, {"", false}, {"   ~~~~\n~~~~~  \n", false},
	} {
		segment := &liveSegment{kind: store.AgentMessage}
		segment.append(tt.text)
		if got := segment.endsInsideCode(); got != tt.inside {
			t.Errorf("%q = %t", tt.text, got)
		}
	}
	f := openSession(t, time.Hour)
	f.committed()
	f.update(
		"{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"```\\none\\n\"}}",
		`{"sessionUpdate":"tool_call","toolCallId":"a","title":"make"}`,
		"{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"two\\n```\\n\"}}",
		`{"sessionUpdate":"tool_call","toolCallId":"b","title":"make"}`,
	)
	events := f.committed()
	if got := kindsOf(events); !slices.Equal(got, []store.Kind{store.ToolCall, store.AgentMessage, store.ToolCall}) || textOf(t, events[1].Payload).Content.Text != "```\none\ntwo\n```\n" {
		t.Errorf("events = %v", got)
	}
}

func TestALateCancelDoesNotReachTheNextPrompt(t *testing.T) {
	f := openSession(t, time.Hour)
	f.prompt("prompt", "wait")
	f.untilStreamed()
	c := f.conversation(f.id)
	c.mu.Lock()
	first := c.turn
	c.mu.Unlock()
	if err := f.Cancel(t.Context(), "cancel", f.id); err != nil {
		t.Fatal(err)
	}
	f.untilCancelled()
	f.prompt("next", "wait")
	f.untilStreamed()
	c.deliverCancel(first)
	if err := f.Cancel(t.Context(), "stop", f.id); err != nil {
		t.Fatal(err)
	}
	f.untilCancelled()
	if cancels := f.received("session/cancel"); cancels != 2 {
		t.Errorf("sent %d cancels for 2 turns", cancels)
	}
}

func TestToolsAreIntroducedAsEachAgentExpects(t *testing.T) {
	for advertised, want := range map[string]string{
		`{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}`: `{"_meta":{"antigravity":{"eagerMcpServers":["chaldea"],"systemPrompt":{"append":HINT}}}}`,
		`{"_meta":{"antigravity":{}}}`:                               `{"_meta":{"antigravity":{"eagerMcpServers":["chaldea"]}}}`,
		`{"sessionCapabilities":{"systemPrompt":{}}}`:                `{"systemPrompt":{"content":[{"text":HINT,"type":"text"}],"mode":"append"}}`,
		`{"sessionCapabilities":{"systemPrompt":null}}`:              `{}`,
	} {
		var c capabilities
		if err := json.Unmarshal([]byte(advertised), &c); err != nil {
			t.Fatal(err)
		}
		params := map[string]any{}
		c.introduceTools(params)
		encoded, err := json.Marshal(params)
		if want = strings.ReplaceAll(want, "HINT", string(text(t, toolHint))); err != nil || string(encoded) != want {
			t.Errorf("%s = %s, %v", advertised, encoded, err)
		}
	}
	if strings.Count(toolHint, "\n") > 1 {
		t.Error("the hint is longer than two lines")
	}
}
