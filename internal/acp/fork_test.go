package acp

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/store"
)

func (f *fixture) sideChat(target string) string {
	f.t.Helper()
	parent, err := f.Store.Session(f.t.Context(), f.id)
	if err != nil {
		f.t.Fatal(err)
	}
	request := NewSession{ID: "side-" + target, ParentID: f.id, Kind: store.KindSide, Target: target, Cwd: f.dataDir}
	if target == parent.Target {
		defaults, err := InheritedDefaults(parent)
		if err != nil {
			f.t.Fatal(err)
		}
		request.ConfigOptions, request.ModeID = defaults.ConfigOptions, defaults.ModeID
	}
	if err := f.Create(f.t.Context(), request.ID, request); err != nil {
		f.t.Fatal(err)
	}
	return request.ID
}

func (f *fixture) converse(sessionID, text string) (handoffs []store.Handoff) {
	f.t.Helper()
	if err := f.Prompt(f.t.Context(), sessionID+text, sessionID, store.TextPrompt(text)); err != nil {
		f.t.Fatal(err)
	}
	for {
		event := f.next()
		if event.SessionID != sessionID {
			continue
		}
		switch event.Kind {
		case store.HandoffRecorded:
			var handoff store.Handoff
			decode(f.t, event, &handoff)
			if event.TurnID == "" {
				f.t.Error("a handoff belongs to no turn")
			}
			handoffs = append(handoffs, handoff)
		case store.TurnCompleted:
			return handoffs
		case store.TurnFailed:
			f.t.Fatalf("failed = %s", event.Payload)
		}
	}
}

func (f *fixture) lastSent(method string) (sent struct {
	SessionID string `json:"sessionId"`
	Prompt    []struct {
		Text string `json:"text"`
	} `json:"prompt"`
}) {
	f.t.Helper()
	for _, m := range slices.Backward(acptest.Journal(f.t, f.journal)) {
		if m.Method == method {
			if err := json.Unmarshal(m.Params, &sent); err != nil {
				f.t.Fatal(err)
			}
			break
		}
	}
	return sent
}

func TestSideChatsForkTheirParent(t *testing.T) {
	for _, profile := range []string{acptest.Claude, acptest.Codex, acptest.Antigravity} {
		t.Run(profile, func(t *testing.T) {
			f := openSession(t, time.Hour, acptest.ProfileEnv, profile)
			if err := f.SetConfigOption(t.Context(), "model", f.id, "model", text(t, "large")); err != nil {
				t.Fatal(err)
			}
			if err := f.SetMode(t.Context(), "mode", f.id, "code"); err != nil {
				t.Fatal(err)
			}
			f.converse(f.id, "remember the walrus")
			parent, err := f.Store.Session(t.Context(), f.id)
			if err != nil {
				t.Fatal(err)
			}
			opened := f.received("session/new")

			side := f.sideChat("example")
			handoffs := f.converse(side, "what animal?")
			if len(handoffs) != 1 || !handoffs[0].Forked || handoffs[0].Summary != "" || handoffs[0].FromSession != f.id || handoffs[0].ToModel != "large" {
				t.Errorf("handoffs = %+v", handoffs)
			}
			if forked := f.lastSent(forkMethod); forked.SessionID != parent.ACPSessionID || f.received("session/new") != opened {
				t.Errorf("forked %q instead of %q", forked.SessionID, parent.ACPSessionID)
			}
			stored, cfg, err := f.conversation(side).settings(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			if sent := f.lastSent("session/prompt"); sent.Prompt[0].Text != "what animal?" || sent.SessionID != stored.ACPSessionID || !strings.HasPrefix(sent.SessionID, "forked-session") {
				t.Errorf("sent = %+v", sent)
			}
			values, _ := f.offered(newTargetInfo(example, projection{ConfigOptions: cfg.ConfigOptions}))
			if values["model"] != "large" || cfg.Modes.CurrentModeID != "code" || stored.PendingHandoffFrom != "" || stored.PendingHandoffSession != "" {
				t.Errorf("side = %+v with %v", stored, values)
			}
			if handoffs := f.converse(side, "again"); len(handoffs) != 0 || f.received(forkMethod) != 1 {
				t.Errorf("forked again: %+v", handoffs)
			}
			transcript, err := f.Transcript(t.Context(), side, 0, 10)
			if err != nil {
				t.Fatal(err)
			}
			if text, err := transcript.Text(); err != nil || strings.Count(text, "Forked from session "+f.id) != 1 {
				t.Errorf("transcript = %q, %v", text, err)
			}
		})
	}
}

func TestSideChatsAreBriefedWhenTheyCannotFork(t *testing.T) {
	for name, tt := range map[string]struct {
		target string
		env    []string
		forks  int
	}{
		"another target": {"other", []string{acptest.ProfileEnv, acptest.Claude}, 0},
		"not offered":    {"example", nil, 0},
		"refused":        {"example", []string{acptest.ProfileEnv, acptest.Claude, acptest.RefuseForkEnv, "1"}, 1},
	} {
		t.Run(name, func(t *testing.T) {
			f := openSession(t, time.Hour, tt.env...)
			f.Options.Targets["other"] = f.Options.Targets["example"]
			f.converse(f.id, "remember the walrus")
			opened := f.received("session/new")
			side := f.sideChat(tt.target)
			handoffs := f.converse(side, "what animal?")
			if len(handoffs) != 1 || handoffs[0].Forked || handoffs[0].Turns != 1 || !strings.Contains(handoffs[0].Summary, "remember the walrus") {
				t.Errorf("handoffs = %+v", handoffs)
			}
			sent := f.lastSent("session/prompt").Prompt[0].Text
			if !strings.HasPrefix(sent, handoffs[0].Summary) || !strings.HasSuffix(sent, "what animal?") {
				t.Errorf("sent = %q", sent)
			}
			if f.received("session/new") != opened+1 || f.received(forkMethod) != tt.forks {
				t.Errorf("opened %d and forked %d sessions", f.received("session/new")-opened, f.received(forkMethod))
			}
			if stored, err := f.Store.Session(t.Context(), side); err != nil || stored.PendingHandoffFrom != "" {
				t.Errorf("side = %+v, %v", stored, err)
			}
		})
	}
}

func TestALostAgentSessionIsBriefedAgain(t *testing.T) {
	for _, load := range []acptest.Load{acptest.LoadUnsupported, acptest.LoadFails, acptest.LoadCrashes} {
		t.Run("load "+string(load), func(t *testing.T) {
			env := []string{acptest.LoadEnv, string(load)}
			first := openSession(t, time.Hour, env...)
			f := first.reopened(env...)
			if handoffs := f.converse(f.id, "remember the walrus"); len(handoffs) != 0 {
				t.Errorf("an empty session was handed off: %+v", handoffs)
			}
			f = f.reopened(env...)
			f.recovers("what animal?", "remember the walrus")
			f.conversation(f.id).connected().stop()
			f.eventually("losing the agent", func() bool { return f.conversation(f.id).connected() == nil })
			f.recovers("and now?", "what animal?")
			if handoffs := f.converse(f.id, "again"); len(handoffs) != 0 || f.lastSent("session/prompt").Prompt[0].Text != "again" {
				t.Errorf("the briefing was repeated: %+v", handoffs)
			}
		})
	}
	env := []string{acptest.ProfileEnv, acptest.Claude}
	first := openSession(t, time.Hour, env...)
	first.converse(first.id, "remember the walrus")
	f := first.reopened(env...)
	if handoffs := f.converse(f.id, "what animal?"); len(handoffs) != 0 || f.lastSent("session/prompt").Prompt[0].Text != "what animal?" {
		t.Errorf("a resumed session was handed off: %+v", handoffs)
	}
}

func (f *fixture) recovers(text, remembered string) {
	f.t.Helper()
	opened := f.received("session/new")
	handoffs := f.converse(f.id, text)
	if len(handoffs) != 1 || handoffs[0].Forked || handoffs[0].FromSession != "" || handoffs[0].FromTarget != "example" || handoffs[0].ToTarget != "example" ||
		handoffs[0].FromModel != "small" || !strings.Contains(handoffs[0].Summary, remembered) || strings.Contains(handoffs[0].Summary, text) {
		f.t.Errorf("handoffs = %+v", handoffs)
		return
	}
	if sent := f.lastSent("session/prompt").Prompt[0].Text; !strings.HasPrefix(sent, handoffs[0].Summary) || !strings.HasSuffix(sent, "\n\n"+text) || strings.Count(sent, text) != 1 {
		f.t.Errorf("sent = %q", sent)
	}
	if f.received("session/new") != opened+1 {
		f.t.Errorf("opened %d sessions", f.received("session/new")-opened)
	}
	if stored, err := f.Store.Session(f.t.Context(), f.id); err != nil || stored.PendingHandoffFrom != "" || stored.ACPSessionID == "" {
		f.t.Errorf("session = %+v, %v", stored, err)
	}
	transcript, err := f.Transcript(f.t.Context(), f.id, 0, 1)
	if err != nil {
		f.t.Fatal(err)
	}
	if recorded, err := transcript.Text(); err != nil || !strings.HasPrefix(recorded, "User:\n"+text+"\n\nHanded off from example to example") {
		f.t.Errorf("transcript = %q, %v", recorded, err)
	}
}
