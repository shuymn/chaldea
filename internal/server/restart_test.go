package server

import (
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const resumptionNotice = "The Chaldea daemon restarted while this turn was in progress"

func (d *daemon) expectStatus(id string, want store.Status) {
	d.t.Helper()
	events, err := d.store.EventsAfter(d.t.Context(), 0, 100_000)
	if err != nil {
		d.t.Fatal(err)
	}
	stored, _ := d.session(id)
	if live := liveStatus(d.t, events, id); live != want || stored.Status != want {
		d.t.Errorf("live %q, stored %q, want %q", live, stored.Status, want)
	}
}

func (d *daemon) expectFailure(id string) {
	d.t.Helper()
	failed := d.history(id, store.TurnFailed)
	if len(failed) != 1 || !strings.Contains(string(failed[0].Payload), `"error":"daemon stopped"`) {
		d.t.Errorf("failed = %+v", failed)
	}
	d.expectStatus(id, store.StatusFailed)
}

func TestInterruptedToolTurnResumesAndDrainsTheQueue(t *testing.T) {
	for _, tt := range []struct {
		name    string
		load    acptest.Load
		profile string
		handoff bool
	}{
		{"resumed", acptest.LoadUnsupported, acptest.Claude, false},
		{"loaded", acptest.LoadSucceeds, "", false},
		{"unsupported", acptest.LoadUnsupported, "", true},
		{"failed", acptest.LoadFails, "", true},
		{"crashed", acptest.LoadCrashes, "", true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			dataDir := t.TempDir()
			target := acptest.Target(t, filepath.Join(dataDir, "journal"), tt.load)
			target.Env[acptest.ProfileEnv] = tt.profile
			options := daemonOptions{dataDir: dataDir, targets: map[string]config.Target{"example": target}}
			first := startDaemon(t, options)
			s := first.connect(0)
			id := first.createSession(s, object{}).ID
			first.command("session.prompt", prompt(id, "slow tool"))
			turnID := s.until(store.ToolCall).TurnID
			first.command("session.queue.add", prompt(id, "queued"))
			first.stop()

			second := startDaemon(t, options)
			resumed := second.connect(s.last)
			resumed.until(store.TurnResumed)
			completed := resumed.until(store.TurnCompleted)
			if completed.TurnID != turnID || !strings.Contains(string(completed.Payload), `"execute":1`) || !strings.Contains(string(completed.Payload), `"lastToolTitle":"make"`) {
				t.Errorf("completed = %+v %s", completed, completed.Payload)
			}
			resumed.untilPrompt("queued")
			resumed.until(store.TurnCompleted)
			second.expectStatus(id, store.StatusIdle)

			if updates := second.history(id, store.ToolUpdate); len(updates) != 1 || !updates[0].InHandoff ||
				string(updates[0].Payload) != `{"sessionUpdate":"tool_call_update","status":"failed","toolCallId":"slow-1"}` {
				t.Errorf("updates = %+v", updates)
			}
			if got := second.prompts(id); !slices.Equal(got, []string{"slow tool", "queued"}) || len(second.queue(id)) != 0 {
				t.Errorf("prompts = %q, queue = %+v", got, second.queue(id))
			}
			sent := second.sent()
			if len(sent) != 3 || !strings.Contains(sent[1], resumptionNotice) {
				t.Fatalf("sent = %q", sent)
			}
			briefed := strings.Contains(sent[1], "User:\nslow tool") && strings.Contains(sent[1], "make (failed)")
			repeated := strings.HasPrefix(sent[1], resumptionNotice) && strings.HasSuffix(sent[1], "\n\nslow tool")
			if briefed != tt.handoff || repeated == tt.handoff {
				t.Errorf("resumed with %q", sent[1])
			}
		})
	}
}

func TestRestartKeepsStreamedOutput(t *testing.T) {
	for _, kind := range []store.SessionKind{store.KindMain, store.KindSide} {
		t.Run(string(kind), func(t *testing.T) {
			options := daemonOptions{dataDir: t.TempDir()}
			first := startDaemon(t, options)
			s := first.connect(0)
			id := first.createSession(s, object{}).ID
			if kind == store.KindSide {
				id = first.createSession(s, object{"kind": "side", "parentId": id}).ID
			}
			first.command("session.prompt", prompt(id, "wait"))
			s.untilLive(store.AgentMessageChunk)
			first.stop()

			second := startDaemon(t, options)
			resumed := second.connect(s.last)
			resumed.until(store.TurnCompleted)
			messages := second.history(id, store.AgentMessage)
			if len(messages) != 2 || messages[0].TurnID != messages[1].TurnID ||
				field[store.TextPayload](t, messages[0]).Content.Text != "waiting" {
				t.Errorf("messages = %+v", messages)
			}
			if sent := second.sent(); len(sent) != 2 || !strings.Contains(sent[1], "User:\nwait\n\nAssistant:\nwaiting") {
				t.Errorf("sent = %q", sent)
			}
			resumed.socket.CloseNow()
			answer := second.query("session.transcript", object{"sessionId": id})
			var page store.TranscriptPage
			if err := json.Unmarshal(answer.Data, &page); err != nil {
				t.Fatal(err)
			}
			if shown := kinds(page.Events); slices.Contains(shown, store.TurnSuspended) || !slices.Contains(shown, store.TurnResumed) {
				t.Errorf("transcript = %v", shown)
			}
		})
	}
}

func TestUndeliveredPromptsSurviveARestart(t *testing.T) {
	dataDir := t.TempDir()
	target := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadUnsupported)
	target.Env[acptest.DelayEnv] = "1s"
	options := daemonOptions{dataDir: dataDir, targets: map[string]config.Target{"example": target}}
	first := startDaemon(t, options)
	s := first.connect(0)
	id := first.createSession(s, object{}).ID
	first.command("session.prompt", prompt(id, "first"))
	first.command("session.steer", prompt(id, "second"))
	s.untilPrompt("second")
	first.stop()

	delete(target.Env, acptest.DelayEnv)
	second := startDaemon(t, options)
	resumed := second.connect(s.last)
	if suspended := field[store.SuspendedTurn](t, resumed.until(store.TurnSuspended)); suspended.Delivered || suspended.Undelivered == nil || suspended.Undelivered.Summary() != "first" {
		t.Errorf("suspended = %+v", suspended)
	}
	resumed.until(store.TurnCompleted)
	if sent := second.sent(); !slices.Equal(sent, []string{"first\n\nsecond"}) {
		t.Errorf("sent = %q", sent)
	}
	if got := second.prompts(id); !slices.Equal(got, []string{"first", "second"}) {
		t.Errorf("prompts = %q", got)
	}
}

func TestOpenRequestsAreCancelledByARestart(t *testing.T) {
	for _, tt := range []struct {
		prompt              string
		requested, resolved store.Kind
	}{
		{"permission", store.PermissionRequested, store.PermissionResolved},
		{"question", store.QuestionRequested, store.QuestionResolved},
	} {
		t.Run(tt.prompt, func(t *testing.T) {
			options := daemonOptions{dataDir: t.TempDir()}
			first := startDaemon(t, options)
			s := first.connect(0)
			id := first.createSession(s, object{}).ID
			first.command("session.prompt", prompt(id, tt.prompt))
			turnID := s.until(tt.requested).TurnID
			first.stop()

			second := startDaemon(t, options)
			resumed := second.connect(s.last)
			resolved := resumed.until(tt.resolved)
			if payload := string(resolved.Payload); resolved.TurnID != turnID || !strings.Contains(payload, `"outcome":"cancelled"`) || !strings.Contains(payload, `"status":"working"`) {
				t.Errorf("resolved = %+v %s", resolved, resolved.Payload)
			}
			resumed.until(store.TurnResumed)
			if completed := resumed.until(store.TurnCompleted); completed.TurnID != turnID {
				t.Errorf("completed = %+v", completed)
			}
			if all := second.history(id, tt.resolved); len(all) != 1 {
				t.Errorf("resolved %d times", len(all))
			}
			second.expectStatus(id, store.StatusIdle)
		})
	}
}

func TestATurnResumesAtMostOnce(t *testing.T) {
	options := daemonOptions{dataDir: t.TempDir(), load: acptest.LoadSucceeds}
	first := startDaemon(t, options)
	s := first.connect(0)
	id := first.createSession(s, object{}).ID
	first.command("session.prompt", prompt(id, acptest.HoldPrompt))
	s.untilLive(store.AgentMessageChunk)
	first.stop()

	second := startDaemon(t, options)
	resumed := second.connect(0)
	if len(resumed.live) == 0 {
		resumed.untilLive(store.AgentMessageChunk)
	}
	second.expectStatus(id, store.StatusWorking)
	second.stop()

	third := startDaemon(t, options)
	third.expectFailure(id)
	if suspended, again := third.history(id, store.TurnSuspended), third.history(id, store.TurnResumed); len(suspended) != 1 || len(again) != 1 {
		t.Errorf("suspended %d times and resumed %d times", len(suspended), len(again))
	}
	if sent := third.sent(); len(sent) != 2 {
		t.Errorf("sent = %q", sent)
	}
}

func recordTurn(t *testing.T, dataDir string, session store.Session, events ...store.NewEvent) {
	t.Helper()
	st, err := store.Open(t.Context(), dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	session.ID, session.Target, session.Cwd = "session-1", "example", t.TempDir()
	session.Config = json.RawMessage(`{}`)
	if err := st.Update(t.Context(), func(tx *store.Tx) error {
		if _, err := tx.CreateSession(session); err != nil {
			return err
		}
		for _, event := range events {
			event.SessionID, event.TurnID = session.ID, "turn-1"
			if err := tx.Append(event); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestOnlyAnUnresumedActiveChatResumes(t *testing.T) {
	started := store.NewEvent{Kind: store.TurnStarted}
	asked := store.NewEvent{Kind: store.UserMessage, Payload: store.TextPrompt("hello")}
	suspended := store.NewEvent{Kind: store.TurnSuspended, Payload: store.SuspendedTurn{Delivered: true}}
	resumed := store.NewEvent{Kind: store.TurnResumed, Payload: object{"delivered": true}}
	chat := store.Session{Kind: store.KindMain, Status: store.StatusWorking, Lifecycle: store.LifecycleActive}
	with := func(change func(*store.Session)) store.Session {
		changed := chat
		change(&changed)
		return changed
	}
	for name, tt := range map[string]struct {
		session store.Session
		events  []store.NewEvent
	}{
		"crashed while running":  {chat, []store.NewEvent{started, asked}},
		"crashed after resuming": {chat, []store.NewEvent{started, asked, suspended, resumed}},
		"settled":                {with(func(s *store.Session) { s.Lifecycle = store.LifecycleSettled }), []store.NewEvent{started, asked, suspended}},
		"subagent":               {with(func(s *store.Session) { s.Kind = store.KindSubagent }), []store.NewEvent{started, asked, suspended}},
		"read-only subagent":     {with(func(s *store.Session) { s.Kind, s.ReadOnly = store.KindSubagent, true }), []store.NewEvent{started, asked, suspended}},
	} {
		t.Run(name, func(t *testing.T) {
			dataDir := t.TempDir()
			recordTurn(t, dataDir, tt.session, tt.events...)
			before := 0
			if slices.ContainsFunc(tt.events, func(event store.NewEvent) bool { return event.Kind == store.TurnResumed }) {
				before = 1
			}
			d := startDaemon(t, daemonOptions{dataDir: dataDir})
			d.expectFailure("session-1")
			if again := d.history("session-1", store.TurnResumed); len(again) != before {
				t.Errorf("resumed = %+v", again)
			}
		})
	}
}

func TestResumptionSettlesWhatTheSuspensionLeftOpen(t *testing.T) {
	dataDir := t.TempDir()
	recordTurn(t, dataDir, store.Session{Kind: store.KindMain, Status: store.StatusApproval, Lifecycle: store.LifecycleActive},
		store.NewEvent{Kind: store.TurnStarted},
		store.NewEvent{Kind: store.UserMessage, Payload: store.TextPrompt("hello")},
		store.NewEvent{Kind: store.ToolCall, Payload: object{"toolCallId": "run-1", "title": "make", "kind": "execute", "status": "pending"}},
		store.NewEvent{Kind: store.PermissionRequested, Payload: object{"permissionId": "open"}},
		store.NewEvent{Kind: store.TurnSuspended, Payload: store.SuspendedTurn{Delivered: true}},
	)
	d := startDaemon(t, daemonOptions{dataDir: dataDir})
	s := d.connect(5)
	s.until(store.TurnCompleted)
	recovered := slices.DeleteFunc(s.events, func(event store.Event) bool { return event.TurnID != "turn-1" })
	if got, want := kinds(recovered[:3]), []store.Kind{store.PermissionResolved, store.ToolUpdate, store.TurnResumed}; !slices.Equal(got, want) {
		t.Fatalf("recovered = %v, want %v", got, want)
	}
	if payload := string(recovered[0].Payload); payload != `{"outcome":{"outcome":"cancelled"},"permissionId":"open","status":"working"}` {
		t.Errorf("resolved = %s", payload)
	}
}

func TestSubagentsDoNotResumeOnTheirOwn(t *testing.T) {
	for _, tt := range []struct {
		name, prompt, failure string
	}{
		{"spawned", `tool subagent_spawn {"prompt":"wait","title":"Child"}`, "daemon stopped"},
		{"native", "native", "the parent agent ended"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			options := daemonOptions{dataDir: t.TempDir()}
			first := startDaemon(t, options)
			s := first.connect(0)
			parent := first.createSession(s, object{}).ID
			first.command("session.prompt", prompt(parent, tt.prompt))
			child := s.created().ID
			s.untilMatch(func(event store.Event) bool { return event.SessionID == child && event.Kind == store.TurnStarted })
			first.stop()

			second := startDaemon(t, options)
			resumed := second.connect(s.last)
			resumed.untilMatch(func(event store.Event) bool { return event.SessionID == parent && event.Kind == store.TurnCompleted })
			failed := second.history(child, store.TurnFailed)
			if len(failed) != 1 || !strings.Contains(string(failed[0].Payload), tt.failure) {
				t.Errorf("failed = %+v", failed)
			}
			if len(second.history(child, store.TurnSuspended)) != 0 || len(second.history(child, store.TurnResumed)) != 0 {
				t.Error("the subagent was resumed")
			}
			second.expectStatus(child, store.StatusFailed)
			second.expectStatus(parent, store.StatusIdle)
		})
	}
}
