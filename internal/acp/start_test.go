package acp

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

func git(t *testing.T, directory string, arguments ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", directory, "-c", "user.name=Operator", "-c", "user.email=operator@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"}, arguments...)...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", arguments, err, output)
	}
	return strings.TrimSpace(string(output))
}

func repository(t *testing.T) (main, linked string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	main, linked = filepath.Join(root, "demo-app"), filepath.Join(root, "linked")
	if err := os.Mkdir(main, 0o700); err != nil {
		t.Fatal(err)
	}
	git(t, main, "init", "--initial-branch=main")
	git(t, main, "commit", "--allow-empty", "--message=initial")
	git(t, main, "worktree", "add", "-b", "topic", linked)
	return main, linked
}

func countWorktrees(t *testing.T, repository string) int {
	t.Helper()
	return strings.Count(git(t, repository, "worktree", "list", "--porcelain"), "worktree ")
}

func (f *fixture) caller(mode string, change func(*NewSession)) string {
	f.t.Helper()
	request := NewSession{ID: "caller", Kind: store.KindMain, Target: "example", Cwd: f.dataDir, ModeID: mode}
	if change != nil {
		change(&request)
	}
	if err := f.Create(f.t.Context(), "create-"+request.ID, request); err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.conversation(request.ID).connect(f.t.Context()); err != nil {
		f.t.Fatal(err)
	}
	return request.ID
}

func (f *fixture) started(callerID string, request StartRequest) (CreatedSession, store.Session) {
	f.t.Helper()
	created, err := f.StartSession(f.t.Context(), callerID, request)
	if err != nil {
		f.t.Fatal(err)
	}
	session, err := f.Store.Session(f.t.Context(), created.SessionID)
	if err != nil {
		f.t.Fatal(err)
	}
	return created, session
}

func (f *fixture) history(sessionID string, kind store.Kind) []store.Event {
	f.t.Helper()
	events, err := f.Store.EventsAfter(f.t.Context(), 0, 10000)
	if err != nil {
		f.t.Fatal(err)
	}
	return slices.DeleteFunc(events, func(event store.Event) bool { return event.SessionID != sessionID || event.Kind != kind })
}

func (f *fixture) untilCompleted(sessionID string, turns int) {
	f.t.Helper()
	f.eventually("completing a turn", func() bool { return len(f.history(sessionID, store.TurnCompleted)) >= turns })
}

func (f *fixture) says(sessionID, text string, turns int) {
	f.t.Helper()
	if err := f.Prompt(f.t.Context(), sessionID+text, sessionID, store.TextPrompt(text)); err != nil {
		f.t.Fatal(err)
	}
	f.untilCompleted(sessionID, turns)
}

func openRealistic(t *testing.T) *fixture {
	t.Helper()
	f := openManager(t, t.TempDir(), acptest.ProfileEnv, acptest.Claude, acptest.InitialModeEnv, "default", acptest.ExtraModeEnv, "bypassPermissions")
	f.cancelGrace = time.Hour
	f.ignoreEvents()
	return f
}

func TestCreatedSessionsRunInANewWorktree(t *testing.T) {
	main, linked := repository(t)
	for name, cwd := range map[string]string{"main checkout": main, "linked worktree": linked} {
		t.Run(name, func(t *testing.T) {
			f := openRealistic(t)
			caller := f.caller("default", func(s *NewSession) {
				s.Cwd, s.AdditionalDirectories = cwd, []string{"/workspace/shared"}
			})
			created, session := f.started(caller, StartRequest{Prompt: "hello", Title: "Topic", NewWorktree: true})
			if created.Cwd == main || created.Cwd == linked || !strings.HasPrefix(filepath.Base(created.Cwd), "demo-app-") || git(t, created.Cwd, "branch", "--show-current") != created.Branch {
				t.Errorf("created = %+v", created)
			}
			if created.Link != "chaldea://sessions/"+session.ID || created.Status != store.StatusWorking || created.Target != "example" {
				t.Errorf("created = %+v", created)
			}
			if session.Kind != store.KindMain || session.ParentID != "" || session.Title != "Topic" || session.Cwd != created.Cwd || session.Branch != created.Branch || !slices.Equal(session.AdditionalDirectories, []string{"/workspace/shared"}) {
				t.Errorf("session = %+v", session)
			}
			f.untilCompleted(session.ID, 1)
			if started := f.history(session.ID, store.TurnStarted); len(started) != 1 || !strings.Contains(string(started[0].Payload), `"spawnedBy":"caller"`) {
				t.Errorf("started = %+v", started)
			}
		})
	}
}

func TestCreatedSessionsStayIdleWithoutAPrompt(t *testing.T) {
	f := openRealistic(t)
	caller := f.caller("default", func(s *NewSession) {
		s.Branch, s.AdditionalDirectories = "topic", []string{"/workspace/shared"}
	})
	created, session := f.started(caller, StartRequest{})
	if created.Status != store.StatusIdle || created.Cwd != f.dataDir || created.Branch != "topic" || !slices.Equal(session.AdditionalDirectories, []string{"/workspace/shared"}) {
		t.Errorf("created = %+v, %+v", created, session)
	}
	if started := f.history(session.ID, store.TurnStarted); len(started) != 0 {
		t.Errorf("started = %+v", started)
	}
	if _, session := f.started(caller, StartRequest{AdditionalDirectories: []string{}}); len(session.AdditionalDirectories) != 0 {
		t.Errorf("directories = %q", session.AdditionalDirectories)
	}
	if again, err := f.StartSession(t.Context(), created.SessionID, StartRequest{}); err != nil || again.Status != store.StatusIdle {
		t.Errorf("an idle session created %+v, %v", again, err)
	}
}

func TestCreatedSessionsChooseTheirWorkspace(t *testing.T) {
	main, linked := repository(t)
	other, _ := repository(t)
	f := openRealistic(t)
	caller := f.caller("default", func(s *NewSession) { s.Cwd, s.AdditionalDirectories = main, []string{linked, other} })
	for name, tt := range map[string]struct {
		request     StartRequest
		cwd, branch string
		directories []string
	}{
		"existing worktree":  {StartRequest{Worktree: linked}, linked, "topic", []string{other}},
		"same repository":    {StartRequest{Repository: main}, main, "main", []string{linked, other}},
		"another repository": {StartRequest{Repository: other}, other, "main", nil},
		"chosen directories": {StartRequest{Repository: other, AdditionalDirectories: []string{main}}, other, "main", []string{main}},
	} {
		created, session := f.started(caller, tt.request)
		if created.Cwd != tt.cwd || created.Branch != tt.branch || !slices.Equal(session.AdditionalDirectories, tt.directories) {
			t.Errorf("%s = %+v with %q", name, created, session.AdditionalDirectories)
		}
	}
	outside := f.caller("default", func(s *NewSession) { s.ID = "outside" })
	if _, err := f.StartSession(t.Context(), outside, StartRequest{NewWorktree: true}); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "specify repository") {
		t.Errorf("a worktree outside a repository = %v", err)
	}
	if created, _ := f.started(outside, StartRequest{Repository: main}); created.Cwd != main {
		t.Errorf("created = %+v", created)
	}
}

func (f *fixture) handedOff(sessionID string) []store.Handoff {
	f.t.Helper()
	var handoffs []store.Handoff
	for _, event := range f.history(sessionID, store.HandoffRecorded) {
		var handoff store.Handoff
		decode(f.t, event, &handoff)
		if event.TurnID == "" {
			f.t.Error("a handoff belongs to no turn")
		}
		handoffs = append(handoffs, handoff)
	}
	return handoffs
}

func TestCreatedSessionsReceiveAHandoff(t *testing.T) {
	main, _ := repository(t)
	for _, tt := range []struct {
		name          string
		request       StartRequest
		busy          bool
		briefed, fork bool
	}{
		{"new worktree", StartRequest{NewWorktree: true, Handoff: true}, false, true, false},
		{"busy origin", StartRequest{Handoff: true}, true, true, false},
		{"same workspace", StartRequest{Handoff: true}, false, false, true},
		{"no handoff", StartRequest{NewWorktree: true}, false, false, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f := openRealistic(t)
			caller := f.caller("default", func(s *NewSession) { s.Cwd = main })
			f.says(caller, "remember the walrus", 1)
			if tt.busy {
				if err := f.Prompt(t.Context(), "busy", caller, store.TextPrompt("wait")); err != nil {
					t.Fatal(err)
				}
				f.eventually("delivering the prompt", func() bool { return f.received("session/prompt") == 2 })
			}
			opened := f.received("session/new")
			tt.request.Prompt = "what animal?"
			created, _ := f.started(caller, tt.request)
			f.untilCompleted(created.SessionID, 1)

			forks, openings := f.received(forkMethod), f.received("session/new")-opened
			if (forks == 1) != tt.fork || (openings == 1) == tt.fork {
				t.Errorf("forked %d and opened %d sessions", forks, openings)
			}
			handoffs, sent := f.handedOff(created.SessionID), f.lastSent("session/prompt").Prompt[0].Text
			if !tt.briefed && !tt.fork {
				if len(handoffs) != 0 || sent != "what animal?" {
					t.Errorf("handoffs = %+v, sent = %q", handoffs, sent)
				}
				return
			}
			if len(handoffs) != 1 || handoffs[0].FromSession != caller || handoffs[0].Forked != tt.fork {
				t.Fatalf("handoffs = %+v", handoffs)
			}
			if tt.fork {
				if sent != "what animal?" {
					t.Errorf("sent = %q", sent)
				}
				return
			}
			if !strings.Contains(handoffs[0].Summary, "remember the walrus") || !strings.HasPrefix(sent, handoffs[0].Summary) || !strings.HasSuffix(sent, "what animal?") {
				t.Errorf("handoff = %+v, sent = %q", handoffs[0], sent)
			}
		})
	}
}

func TestAnIdleHandoffWaitsForTheFirstPrompt(t *testing.T) {
	f := openRealistic(t)
	caller := f.caller("default", nil)
	created, session := f.started(caller, StartRequest{Handoff: true})
	if session.PendingHandoffSession != caller || session.PendingHandoffFrom != "example" || f.conversation(session.ID).connected() != nil {
		t.Errorf("session = %+v", session)
	}
	f.says(caller, "remember the walrus", 1)
	f.says(created.SessionID, "what animal?", 1)
	if handoffs := f.handedOff(created.SessionID); len(handoffs) != 1 || handoffs[0].FromSession != caller {
		t.Errorf("handoffs = %+v", handoffs)
	}
}

func TestSideChatsAreBriefedWhileTheirParentIsBusy(t *testing.T) {
	f := openRealistic(t)
	f.id = f.caller("default", nil)
	f.says(f.id, "remember the walrus", 1)
	if err := f.Prompt(t.Context(), "busy", f.id, store.TextPrompt("wait")); err != nil {
		t.Fatal(err)
	}
	side := f.sideChat("example")
	f.says(side, "what animal?", 1)
	if handoffs := f.handedOff(side); len(handoffs) != 1 || handoffs[0].Forked || !strings.Contains(handoffs[0].Summary, "remember the walrus") || f.received(forkMethod) != 0 {
		t.Errorf("handoffs = %+v", handoffs)
	}
}

func TestCreatedSessionsNeverExceedTheirCaller(t *testing.T) {
	main, _ := repository(t)
	for _, tt := range []struct {
		caller   string
		allowed  map[string]string
		rejected []string
	}{
		{"plan", map[string]string{"": "plan", "plan": "plan"}, []string{"default", "accept-edits", "auto", "bypassPermissions"}},
		{"default", map[string]string{"": "default", "plan": "plan", "Default": "default"}, []string{"accept-edits", "auto", "bypassPermissions"}},
		{"accept-edits", map[string]string{"": "accept-edits", "default": "default"}, []string{"auto", "bypassPermissions"}},
		{"auto", map[string]string{"": "auto", "accept-edits": "accept-edits"}, []string{"bypassPermissions"}},
		{"bypassPermissions", map[string]string{"": "bypassPermissions", "auto": "auto"}, []string{"missing"}},
	} {
		t.Run(tt.caller, func(t *testing.T) {
			f := openRealistic(t)
			f.saveDefaults(`{"targets":{"other":{"modeId":"bypassPermissions"}}}`)
			caller := f.caller(tt.caller, func(s *NewSession) { s.Cwd = main })
			for _, target := range []string{"example", "other"} {
				for mode, want := range tt.allowed {
					created, _ := f.started(caller, StartRequest{Target: target, Mode: mode})
					if _, err := f.conversation(created.SessionID).connect(t.Context()); err != nil {
						t.Fatal(err)
					}
					if cfg := f.configured(created.SessionID); cfg.mode() != want || cfg.Modes.CurrentModeID != want {
						t.Errorf("%s with %q started in %q", target, mode, cfg.mode())
					}
				}
				before := countWorktrees(t, main)
				for _, mode := range tt.rejected {
					if created, err := f.StartSession(t.Context(), caller, StartRequest{Target: target, Mode: mode}); !errors.Is(err, ErrInvalid) {
						t.Errorf("%s with %q = %+v, %v", target, mode, created, err)
					}
					if created, err := f.StartSession(t.Context(), caller, StartRequest{Target: target, Mode: mode, NewWorktree: true}); !errors.Is(err, ErrInvalid) {
						t.Errorf("%s with %q in a worktree = %+v, %v", target, mode, created, err)
					}
				}
				if after := countWorktrees(t, main); after != before {
					t.Errorf("rejected calls left %d worktrees", after-before)
				}
			}
			created, err := f.StartSession(t.Context(), caller, StartRequest{NewWorktree: true})
			if (tt.caller == "plan") != errors.Is(err, ErrInvalid) || tt.caller != "plan" && (err != nil || created.Cwd == main) {
				t.Errorf("a new worktree = %+v, %v", created, err)
			}
		})
	}
}

func TestASupervisedSessionCannotCreateAWritableOne(t *testing.T) {
	f := openManager(t, t.TempDir())
	f.ignoreEvents()
	caller := f.caller("ask", nil)
	if _, session := f.started(caller, StartRequest{}); chosen(t, session) != "{} ask" {
		t.Errorf("session = %s", session.Config)
	}
	if _, err := f.StartSession(t.Context(), caller, StartRequest{Mode: "code"}); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "exceeds") {
		t.Errorf("code = %v", err)
	}

	custom := openManager(t, t.TempDir(), acptest.ProfileEnv, acptest.Claude, acptest.InitialModeEnv, "default", acptest.ExtraModeEnv, "architect")
	custom.ignoreEvents()
	unknown := custom.caller("architect", nil)
	for _, tt := range []struct {
		request StartRequest
		want    string
	}{
		{StartRequest{}, "architect"},
		{StartRequest{Mode: "default"}, "default"},
	} {
		_, session := custom.started(unknown, tt.request)
		cfg := parsed[SessionConfig](t, string(session.Config))
		if got := cfg.mode(); got != tt.want {
			t.Errorf("%+v = %q (%s), want %q", tt.request, got, session.Config, tt.want)
		}
	}
	for _, rejected := range []string{"architect", "auto"} {
		if _, err := custom.StartSession(t.Context(), unknown, StartRequest{Mode: rejected}); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s = %v", rejected, err)
		}
	}
}

func TestCreatedSessionsUseTheChosenModelAndEffort(t *testing.T) {
	f := openManager(t, t.TempDir())
	f.ignoreEvents()
	f.saveDefaults(`{"targets":{"other":{"configOptions":{"model":"large","effort":"high"},"modeId":"ask"}}}`)
	caller := f.caller("ask", func(s *NewSession) {
		s.ConfigOptions = map[string]json.RawMessage{"model": text(t, "large"), "effort": text(t, "high")}
	})
	for _, tt := range []struct {
		request StartRequest
		want    string
	}{
		{StartRequest{}, `{"effort":"high","model":"large"} ask`},
		{StartRequest{Model: "small"}, `{"model":"small"} ask`},
		{StartRequest{Target: "other", Effort: "medium"}, `{"effort":"medium","model":"large"} ask`},
	} {
		if _, session := f.started(caller, tt.request); chosen(t, session) != tt.want {
			t.Errorf("%+v = %s", tt.request, session.Config)
		}
	}
}

func TestInvalidSessionsAreRejectedBeforeAWorktreeIsCreated(t *testing.T) {
	main, _ := repository(t)
	f := openRealistic(t)
	f.Options.Targets["remote"] = config.Target{Command: "agent", Hosts: []string{"devbox"}}
	caller := f.caller("default", func(s *NewSession) { s.Cwd = main })
	subagent := f.caller("default", func(s *NewSession) {
		s.ID, s.Kind, s.ParentID, s.Cwd = "subagent", store.KindSubagent, caller, main
	})
	before := countWorktrees(t, main)
	for name, tt := range map[string]struct {
		caller  string
		request StartRequest
		want    string
	}{
		"subagent":             {subagent, StartRequest{}, "a subagent cannot create a main session"},
		"blank prompt":         {caller, StartRequest{Prompt: " \n"}, "prompt cannot be blank"},
		"another host":         {caller, StartRequest{Target: "remote"}, "enabled targets: example"},
		"relative directories": {caller, StartRequest{AdditionalDirectories: []string{"shared"}}, "absolute paths"},
		"unknown model":        {caller, StartRequest{Model: "huge"}, "is not offered"},
	} {
		tt.request.NewWorktree = true
		if created, err := f.StartSession(t.Context(), tt.caller, tt.request); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), tt.want) {
			t.Errorf("%s = %+v, %v", name, created, err)
		}
	}
	stopped, stop := context.WithCancelCause(t.Context())
	stop(ErrTurnStopped)
	if _, err := f.StartSession(stopped, caller, StartRequest{NewWorktree: true}); !errors.Is(err, ErrTurnStopped) {
		t.Errorf("a stopped call = %v", err)
	}
	if after := countWorktrees(t, main); after != before {
		t.Errorf("%d worktrees were left behind", after-before)
	}
}

func TestATurnStartedByAnAgentCannotCreateSessions(t *testing.T) {
	env := []string{acptest.ProfileEnv, acptest.Claude, acptest.InitialModeEnv, "default"}
	f := openManager(t, t.TempDir(), env...)
	f.cancelGrace = time.Hour
	f.ignoreEvents()
	caller := f.caller("default", nil)
	created, _ := f.started(caller, StartRequest{Prompt: "wait"})
	expect := func(f *fixture, allowed bool) {
		t.Helper()
		_, err := f.StartSession(t.Context(), created.SessionID, StartRequest{})
		if allowed && err != nil || !allowed && (!errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "started by an agent")) {
			t.Errorf("the second hop = %v", err)
		}
	}
	expect(f, false)
	f.eventually("delivering the prompt", func() bool { return f.received("session/prompt") == 1 })
	if err := f.Cancel(t.Context(), "stop the caller", caller); err != nil {
		t.Fatal(err)
	}
	if !f.busy(created.SessionID) {
		t.Error("stopping the caller stopped the created session")
	}

	next := f.reopened(env...)
	next.ignoreEvents()
	next.eventually("resuming the turn", func() bool { return len(next.history(created.SessionID, store.TurnResumed)) == 1 })
	expect(next, false)
	next.untilCompleted(created.SessionID, 1)
	expect(next, false)
	next.says(created.SessionID, "a human asks", 2)
	expect(next, true)
}
