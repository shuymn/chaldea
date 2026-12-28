package server

import (
	"cmp"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	resumptionNotice = "The Chaldea daemon restarted while this turn was in progress"
	subagentNotice   = "The following subagent sessions were stopped by the daemon restart"

	startDelay = "1s"
)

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

func TestUndeliveredPromptsSurviveRestarts(t *testing.T) {
	for name, undeliveredRestarts := range map[string]int{"once": 1, "twice": 2, "three times": 3} {
		t.Run(name, func(t *testing.T) {
			dataDir := t.TempDir()
			target := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadUnsupported)
			target.Env[acptest.DelayEnv] = startDelay
			options := daemonOptions{dataDir: dataDir, targets: map[string]config.Target{"example": target}}
			first := startDaemon(t, options)
			s := first.connect(0)
			id := first.createSession(s, object{}).ID
			first.command("session.prompt", prompt(id, "first"))
			first.command("session.steer", prompt(id, "second"))
			s.untilPrompt("second")
			first.stop()
			for range undeliveredRestarts - 1 {
				startDaemon(t, options).stop()
			}

			delete(target.Env, acptest.DelayEnv)
			last := startDaemon(t, options)
			last.connect(s.last).until(store.TurnCompleted)
			suspensions := last.history(id, store.TurnSuspended)
			if len(suspensions) != undeliveredRestarts || len(last.history(id, store.TurnResumed)) != undeliveredRestarts {
				t.Errorf("suspended = %+v", suspensions)
			}
			for _, event := range suspensions {
				if suspended := field[store.SuspendedTurn](t, event); suspended.Delivered || suspended.Undelivered == nil || suspended.Undelivered.AgentText() != "first" {
					t.Errorf("suspended = %+v", suspended)
				}
			}
			if sent := last.sent(); !slices.Equal(sent, []string{"first\n\nsecond"}) {
				t.Errorf("sent = %q", sent)
			}
			if got := last.prompts(id); !slices.Equal(got, []string{"first", "second"}) {
				t.Errorf("prompts = %q", got)
			}
		})
	}
}

func TestADeliveredTurnStaysDeliveredWhenItsResumptionIsNot(t *testing.T) {
	dataDir := t.TempDir()
	target := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadSucceeds)
	options := daemonOptions{dataDir: dataDir, targets: map[string]config.Target{"example": target}}
	first := startDaemon(t, options)
	s := first.connect(0)
	id := first.createSession(s, object{}).ID
	first.command("session.prompt", prompt(id, "wait"))
	s.untilLive(store.AgentMessageChunk)
	first.stop()

	target.Env[acptest.DelayEnv] = startDelay
	second := startDaemon(t, options)
	second.stop()
	if sent := second.sent(); !slices.Equal(sent, []string{"wait"}) {
		t.Fatalf("sent = %q", sent)
	}

	delete(target.Env, acptest.DelayEnv)
	third := startDaemon(t, options)
	third.connect(s.last).until(store.TurnCompleted)
	suspensions := third.history(id, store.TurnSuspended)
	if len(suspensions) != 2 || len(third.history(id, store.TurnResumed)) != 2 {
		t.Errorf("suspended = %+v", suspensions)
	}
	for _, event := range suspensions {
		if suspended := field[store.SuspendedTurn](t, event); !suspended.Delivered || suspended.Undelivered != nil {
			t.Errorf("suspended = %+v", suspended)
		}
	}
	if sent := third.sent(); len(sent) != 2 || !strings.HasPrefix(sent[1], resumptionNotice) || !strings.HasSuffix(sent[1], "\n\nwait") {
		t.Errorf("sent = %q", sent)
	}
	third.expectStatus(id, store.StatusIdle)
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

func TestATurnSurvivesEveryGracefulRestart(t *testing.T) {
	dataDir := t.TempDir()
	target := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadSucceeds)
	options := daemonOptions{dataDir: dataDir, targets: map[string]config.Target{"example": target}}
	first := startDaemon(t, options)
	s := first.connect(0)
	id := first.createSession(s, object{}).ID
	first.command("session.prompt", prompt(id, acptest.HoldPrompt))
	turnID := s.until(store.TurnStarted).TurnID
	first.command("session.queue.add", prompt(id, "queued"))
	s.untilLive(store.AgentMessageChunk)
	first.stop()

	second := startDaemon(t, options)
	second.connect(0).untilLive(store.AgentMessageChunk)
	second.expectStatus(id, store.StatusWorking)
	second.stop()

	target.Env[acptest.LoadEnv] = string(acptest.LoadUnsupported)
	third := startDaemon(t, options)
	resumed := third.connect(s.last)
	if completed := resumed.until(store.TurnCompleted); completed.TurnID != turnID {
		t.Errorf("completed = %+v", completed)
	}
	resumed.untilPrompt("queued")
	resumed.until(store.TurnCompleted)
	third.expectStatus(id, store.StatusIdle)
	for _, kind := range []store.Kind{store.TurnSuspended, store.TurnResumed} {
		recorded := third.history(id, kind)
		if len(recorded) != 2 || recorded[0].TurnID != turnID || recorded[1].TurnID != turnID {
			t.Errorf("%s = %+v", kind, recorded)
		}
	}
	if got := third.prompts(id); !slices.Equal(got, []string{acptest.HoldPrompt, "queued"}) || len(third.queue(id)) != 0 {
		t.Errorf("prompts = %q, queue = %+v", got, third.queue(id))
	}
	if sent := third.sent(); len(sent) != 4 || !strings.Contains(sent[1], resumptionNotice) || !strings.Contains(sent[2], resumptionNotice) {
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
	session.Target, session.Cwd = "example", t.TempDir()
	session.ID = cmp.Or(session.ID, "session-1")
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

func TestOnlyASuspendedActiveChatResumes(t *testing.T) {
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
		parent  []store.NewEvent
	}{
		"crashed while running":           {chat, []store.NewEvent{started, asked}, nil},
		"crashed after resuming":          {chat, []store.NewEvent{started, asked, suspended, resumed}, nil},
		"crashed after second resumption": {chat, []store.NewEvent{started, asked, suspended, resumed, suspended, resumed}, nil},
		"settled":                         {with(func(s *store.Session) { s.Lifecycle = store.LifecycleSettled }), []store.NewEvent{started, asked, suspended}, nil},
		"orphan subagent":                 {with(func(s *store.Session) { s.Kind = store.KindSubagent }), []store.NewEvent{started, asked, suspended}, nil},
		"read-only subagent": {
			with(func(s *store.Session) { s.Kind, s.ParentID, s.ReadOnly = store.KindSubagent, "parent-1", true }),
			[]store.NewEvent{started, asked, suspended}, []store.NewEvent{started, asked, {Kind: store.TurnCompleted}},
		},
		"subagent with unfinished parent": {
			with(func(s *store.Session) { s.Kind, s.ParentID = store.KindSubagent, "parent-1" }),
			[]store.NewEvent{started, asked, suspended}, []store.NewEvent{started, asked, suspended},
		},
	} {
		t.Run(name, func(t *testing.T) {
			dataDir := t.TempDir()
			if tt.session.ParentID != "" {
				parent := chat
				parent.ID = tt.session.ParentID
				recordTurn(t, dataDir, parent, tt.parent...)
			}
			recordTurn(t, dataDir, tt.session, tt.events...)
			before := 0
			for _, event := range tt.events {
				if event.Kind == store.TurnResumed {
					before++
				}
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
			notified := slices.ContainsFunc(second.sent(), func(sent string) bool {
				return strings.Contains(sent, resumptionNotice) && strings.Contains(sent, "- `"+child+"` (\"Child\", target `example`)")
			})
			if spawned := tt.name == "spawned"; notified != spawned {
				t.Errorf("sent = %q", second.sent())
			}
			if mentioned := strings.Contains(strings.Join(second.sent(), "\n"), subagentNotice); mentioned != notified {
				t.Errorf("a subagent notice was sent: %t", mentioned)
			}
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

func (d *daemon) spawnWorker(s *stream, parentID string) (childID, turnID string) {
	d.t.Helper()
	d.command("session.prompt", prompt(parentID, `tool subagent_spawn {"prompt":"slow tool","title":"Worker","wait":false}`))
	childID = s.created().ID
	pending := map[string]store.Kind{childID: store.ToolCall, parentID: store.TurnCompleted}
	for len(pending) > 0 {
		event := s.untilMatch(func(event store.Event) bool { return pending[event.SessionID] == event.Kind })
		if event.SessionID == childID {
			turnID = event.TurnID
		}
		delete(pending, event.SessionID)
	}
	return childID, turnID
}

func (d *daemon) expectResumed(s *stream, id, turnID string) {
	d.t.Helper()
	for _, kind := range []store.Kind{store.TurnResumed, store.TurnCompleted} {
		if len(d.history(id, kind)) == 0 {
			s.untilMatch(func(event store.Event) bool { return event.SessionID == id && event.Kind == kind })
		}
		if recorded := d.history(id, kind); recorded[len(recorded)-1].TurnID != turnID {
			d.t.Errorf("%s = %+v", kind, recorded)
		}
	}
	d.expectStatus(id, store.StatusIdle)
}

func TestAStandaloneSubagentResumes(t *testing.T) {
	options := daemonOptions{dataDir: t.TempDir()}
	first := startDaemon(t, options)
	s := first.connect(0)
	parent := first.createSession(s, object{}).ID
	child, turnID := first.spawnWorker(s, parent)
	first.expectStatus(parent, store.StatusIdle)
	first.stop()

	second := startDaemon(t, options)
	second.expectStatus(parent, store.StatusIdle)
	second.expectResumed(second.connect(s.last), child, turnID)
	second.expectStatus(parent, store.StatusIdle)
	if len(second.history(parent, store.TurnStarted)) != 1 || len(second.history(parent, store.TurnResumed)) != 0 {
		t.Error("the idle parent ran again")
	}
}

func TestASideChatsSubagentResumesBesideABusyMainChat(t *testing.T) {
	options := daemonOptions{dataDir: t.TempDir()}
	first := startDaemon(t, options)
	s := first.connect(0)
	root := first.createSession(s, object{}).ID
	side := first.createSession(s, object{"kind": "side", "parentId": root}).ID
	child, childTurn := first.spawnWorker(s, side)
	first.command("session.prompt", prompt(root, "wait"))
	rootTurn := s.untilMatch(func(event store.Event) bool { return event.SessionID == root && event.Kind == store.TurnStarted }).TurnID
	if len(s.live) == 0 || s.live[len(s.live)-1].SessionID != root {
		s.untilLive(store.AgentMessageChunk)
	}
	first.stop()

	second := startDaemon(t, options)
	resumed := second.connect(s.last)
	second.expectResumed(resumed, root, rootTurn)
	second.expectResumed(resumed, child, childTurn)
	second.expectStatus(side, store.StatusIdle)
	if sent := strings.Join(second.sent(), "\n"); strings.Contains(sent, subagentNotice) {
		t.Errorf("a resumed subagent was reported as stopped: %q", sent)
	}
}

func (d *daemon) spawnBusyChild(s *stream, parentID, target string) string {
	d.t.Helper()
	spawned, err := d.dispatcher.Manager.Spawn(d.t.Context(), parentID, acp.SpawnRequest{Prompt: "slow tool", Target: target, Title: "Worker"})
	if err != nil {
		d.t.Fatal(err)
	}
	s.untilMatch(func(event store.Event) bool {
		return event.SessionID == spawned.SessionID && event.Kind == store.ToolCall
	})
	return spawned.SessionID
}

func (d *daemon) resumptions() []string {
	d.t.Helper()
	return slices.DeleteFunc(d.sent(), func(sent string) bool { return !strings.Contains(sent, resumptionNotice) })
}

func (d *daemon) expectReported(resumption string, reported, omitted []string) {
	d.t.Helper()
	_, notice, _ := strings.Cut(resumption, subagentNotice)
	for _, id := range reported {
		if strings.Count(notice, "- `"+id+"`") != 1 {
			d.t.Errorf("%s is not reported once in %q", id, resumption)
		}
	}
	for _, id := range omitted {
		if strings.Contains(notice, id) {
			d.t.Errorf("%s is reported in %q", id, resumption)
		}
	}
}

func TestEachStoppedSubagentIsReportedOnce(t *testing.T) {
	dataDir := t.TempDir()
	target := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadSucceeds)
	options := daemonOptions{dataDir: dataDir, targets: map[string]config.Target{"example": target}}
	first := startDaemon(t, options)
	s := first.connect(0)
	parent := first.createSession(s, object{}).ID
	first.command("session.prompt", prompt(parent, acptest.HoldPrompt))
	s.untilLive(store.AgentMessageChunk)
	earlier := first.spawnBusyChild(s, parent, "example")
	first.stop()

	second := startDaemon(t, options)
	resumed := second.connect(0)
	resumed.untilLive(store.AgentMessageChunk)
	later := second.spawnBusyChild(resumed, parent, "example")
	second.stop()

	target.Env[acptest.LoadEnv] = string(acptest.LoadUnsupported)
	third := startDaemon(t, options)
	third.connect(resumed.last).until(store.TurnCompleted)
	resumptions := third.resumptions()
	if len(resumptions) != 2 {
		t.Fatalf("resumptions = %q", resumptions)
	}
	third.expectReported(resumptions[0], []string{earlier}, []string{later})
	third.expectReported(resumptions[1], []string{later}, []string{earlier})
	third.expectFailure(earlier)
	third.expectFailure(later)
	third.expectStatus(parent, store.StatusIdle)
}

func TestAnUndeliveredSubagentReportIsRepeated(t *testing.T) {
	dataDir := t.TempDir()
	target := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadSucceeds)
	options := daemonOptions{dataDir: dataDir, targets: map[string]config.Target{"example": target}}
	first := startDaemon(t, options)
	s := first.connect(0)
	parent := first.createSession(s, object{}).ID
	first.command("session.prompt", prompt(parent, "wait"))
	s.untilLive(store.AgentMessageChunk)
	child := first.spawnBusyChild(s, parent, "example")
	first.stop()

	target.Env[acptest.DelayEnv] = startDelay
	second := startDaemon(t, options)
	second.stop()
	if resumptions := second.resumptions(); len(resumptions) != 0 {
		t.Fatalf("resumptions = %q", resumptions)
	}

	delete(target.Env, acptest.DelayEnv)
	third := startDaemon(t, options)
	third.connect(s.last).until(store.TurnCompleted)
	resumptions := third.resumptions()
	if len(resumptions) != 1 {
		t.Fatalf("resumptions = %q", resumptions)
	}
	third.expectReported(resumptions[0], []string{child}, nil)
	if again := third.history(parent, store.TurnResumed); len(again) != 2 {
		t.Errorf("the parent resumed %d times", len(again))
	}
}

func TestACompactionLeavesTheSubagentReportToItsResumption(t *testing.T) {
	const compaction = "/compact " + acptest.HoldPrompt
	dataDir := t.TempDir()
	target := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadUnsupported)
	target.Env[acptest.DelayEnv] = startDelay
	worker := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadUnsupported)
	options := daemonOptions{dataDir: dataDir, targets: map[string]config.Target{"example": target, "worker": worker}}
	first := startDaemon(t, options)
	s := first.connect(0)
	parent := first.createSession(s, object{}).ID
	child := first.spawnBusyChild(s, parent, "worker")
	first.command("session.prompt", prompt(parent, compaction))
	turnID := s.untilMatch(func(event store.Event) bool { return event.SessionID == parent && event.Kind == store.TurnStarted }).TurnID
	first.expectStatus(child, store.StatusWorking)
	first.stop()
	if sent := first.sent(); !slices.Equal(sent, []string{"slow tool"}) {
		t.Fatalf("sent = %q", sent)
	}

	delete(target.Env, acptest.DelayEnv)
	second := startDaemon(t, options)
	second.expectFailure(child)
	second.connect(s.last).untilLive(store.AgentMessageChunk)
	second.stop()
	if sent := second.sent(); !slices.Equal(sent, []string{"slow tool", compaction}) {
		t.Fatalf("sent = %q", sent)
	}

	third := startDaemon(t, options)
	if completed := third.connect(s.last).until(store.TurnCompleted); completed.TurnID != turnID {
		t.Errorf("completed = %+v", completed)
	}
	var delivered []bool
	for _, event := range third.history(parent, store.TurnSuspended) {
		delivered = append(delivered, field[store.SuspendedTurn](t, event).Delivered)
	}
	if !slices.Equal(delivered, []bool{false, true}) {
		t.Errorf("delivered = %t", delivered)
	}
	resumptions := third.resumptions()
	if len(resumptions) != 1 {
		t.Fatalf("resumptions = %q", resumptions)
	}
	third.expectReported(resumptions[0], []string{child}, nil)
	third.expectStatus(parent, store.StatusIdle)
}

func TestASubagentStopsWithAParentThatCannotSuspend(t *testing.T) {
	options := daemonOptions{dataDir: t.TempDir(), load: acptest.LoadSucceeds}
	first := startDaemon(t, options)
	s := first.connect(0)
	parent := first.createSession(s, object{}).ID
	first.command("session.prompt", prompt(parent, acptest.HoldPrompt))
	s.untilLive(store.AgentMessageChunk)
	child := first.spawnBusyChild(s, parent, "example")
	first.command("session.lifecycle.set", object{"sessionId": parent, "lifecycle": store.LifecycleSettled})
	first.expectStatus(parent, store.StatusWorking)
	first.expectStatus(child, store.StatusWorking)
	first.stop()

	second := startDaemon(t, options)
	for _, id := range []string{parent, child} {
		second.expectFailure(id)
		if len(second.history(id, store.TurnSuspended)) != 0 || len(second.history(id, store.TurnResumed)) != 0 {
			t.Errorf("%s was suspended", id)
		}
	}
	if stored, _ := second.session(child); stored.Lifecycle != store.LifecycleActive {
		t.Errorf("child lifecycle = %s", stored.Lifecycle)
	}
}
