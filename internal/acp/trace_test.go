package acp

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/store"
)

type completedTurn struct {
	StopReason    string     `json:"stopReason"`
	Tools         toolCounts `json:"tools"`
	LastToolTitle string     `json:"lastToolTitle"`
}

func (f *fixture) replay(name string) ([]store.Event, completedTurn) {
	f.t.Helper()
	f.prompt("replay", acptest.TracePrompt(f.t, name))
	var events []store.Event
	timeout := time.After(waitTimeout)
	for {
		select {
		case event := <-f.events:
			events = append(events, event)
			switch event.Kind {
			case store.PermissionRequested:
				var requested struct {
					PermissionID string `json:"permissionId"`
				}
				decode(f.t, event, &requested)
				if err := f.Respond(f.t.Context(), "respond", f.id, requested.PermissionID, "allow"); err != nil {
					f.t.Fatal(err)
				}
			case store.TurnCompleted:
				var completed completedTurn
				decode(f.t, event, &completed)
				return events, completed
			}
		case <-timeout:
			f.t.Fatalf("%s did not complete", name)
		}
	}
}

func decode(t *testing.T, event store.Event, target any) {
	t.Helper()
	if err := json.Unmarshal(event.Payload, target); err != nil {
		t.Fatalf("%s: %v", event.Kind, err)
	}
}

func count(events []store.Event) map[store.Kind]int {
	counts := map[store.Kind]int{}
	for _, event := range events {
		counts[event.Kind]++
	}
	return counts
}

func TestTracesAreTranscribed(t *testing.T) {
	for _, tt := range []struct {
		trace     string
		counts    map[store.Kind]int
		tools     toolCounts
		lastTitle string
	}{
		{
			trace: "claude-explore-and-edit",
			counts: map[store.Kind]int{
				store.PlanUpdated: 4, store.ToolCall: 3, store.ToolUpdate: 5, store.UsageUpdated: 1,
			},
			tools:     toolCounts{Read: 1, Edit: 1, Execute: 1},
			lastTitle: "Edit /workspace/acme-web/src/hooks/useSession.ts",
		},
		{
			trace: "codex-interleaved-heredoc",
			counts: map[store.Kind]int{
				store.NoticeReceived: 3, store.AgentThought: 1, store.AgentMessage: 3, store.ToolCall: 2, store.ToolUpdate: 2,
			},
			tools:     toolCounts{Execute: 2},
			lastTitle: "/bin/zsh -lc 'pnpm test --filter auth'",
		},
		{
			trace: "antigravity-tools-and-approval",
			counts: map[store.Kind]int{
				store.AgentThought: 1, store.ToolCall: 2, store.ToolUpdate: 3,
				store.PermissionRequested: 1, store.PermissionResolved: 1,
			},
			tools:     toolCounts{Execute: 1},
			lastTitle: "go test ./internal/...",
		},
	} {
		t.Run(tt.trace, func(t *testing.T) {
			f := openSession(t, time.Hour)
			events, completed := f.replay(tt.trace)
			counts := count(events)
			for kind, want := range tt.counts {
				if counts[kind] != want {
					t.Errorf("%s = %d, want %d", kind, counts[kind], want)
				}
			}
			for _, event := range events {
				if (event.Kind == store.PlanUpdated || event.Kind == store.NoticeReceived) && (event.InHandoff || event.SearchText != "") {
					t.Errorf("%s: handoff = %t, search text = %q", event.Kind, event.InHandoff, event.SearchText)
				}
			}
			if completed.StopReason != "end_turn" || completed.Tools != tt.tools || completed.LastToolTitle != tt.lastTitle {
				t.Errorf("completed = %+v", completed)
			}
		})
	}
}

func TestPlanRemovalAndNoticesAreTranscribed(t *testing.T) {
	f := openSession(t, time.Hour)
	c := f.conversation(f.id)
	for _, raw := range []string{
		`{"sessionUpdate":"notice","title":" "}`,
		`{"sessionUpdate":"notice"}`,
		`{"sessionUpdate":"notice","title":7}`,
		`{"sessionUpdate":"available_commands_update","availableCommands":[]}`,
		`{"sessionUpdate":"plan_update","entries":[]}`,
		`{"sessionUpdate":"plan_removed","entries":[]}`,
		`{"sessionUpdate":"notice","title":"Sandbox disabled"}`,
	} {
		c.mu.Lock()
		err := c.link.update(c, json.RawMessage(raw))
		c.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
	}
	var got []store.Kind
	for range 3 {
		got = append(got, (<-f.events).Kind)
	}
	if want := []store.Kind{store.PlanUpdated, store.PlanUpdated, store.NoticeReceived}; !slices.Equal(got, want) {
		t.Errorf("events = %v", got)
	}
}

func TestToolLogSeparatesSearchesAndBoundsTitles(t *testing.T) {
	var log toolLog
	for _, kind := range []string{"read", "fetch", "search", "edit", "delete", "move", "execute", "think"} {
		log.observe(kind, kind, kind, "")
	}
	if want := (toolCounts{Read: 2, Search: 1, Edit: 3, Execute: 1, Other: 1}); log.counts() != want {
		t.Errorf("counts = %+v", log.counts())
	}
	log.observe("long", "execute", "\n  "+strings.Repeat("検", 200)+"\nsecond line", "")
	if utf8.RuneCountInString(log.lastTitle) != 160 || strings.Contains(log.lastTitle, "\n") {
		t.Errorf("last title = %q", log.lastTitle)
	}
	log.observe("heredoc", "execute", "python3 - <<'PY' \nprint(1)\nPY", "")
	if log.lastTitle != "python3 - <<'PY'" {
		t.Errorf("last title = %q", log.lastTitle)
	}
}
