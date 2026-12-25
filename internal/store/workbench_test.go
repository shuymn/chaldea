package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestPreviousSchemaIsUpgradedInPlace(t *testing.T) {
	dir := t.TempDir()
	db, err := sql.Open("sqlite", filepath.Join(dir, fileName))
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		`CREATE TABLE sessions (
			id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, title_locked INTEGER NOT NULL,
			host TEXT NOT NULL, target TEXT NOT NULL, acp_session_id TEXT NOT NULL, cwd TEXT NOT NULL, additional_directories TEXT NOT NULL,
			branch TEXT NOT NULL, status TEXT NOT NULL, lifecycle TEXT NOT NULL, unread INTEGER NOT NULL, config_json TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT`,
		`INSERT INTO sessions VALUES ('session-1', '', 'main', '', 0, '', 'example', 'agent-1', '/workspace/demo-app', '[]', 'main', 'idle', 'active', 0, '{}', '1', '1')`,
		`CREATE TABLE target_projections (
			target TEXT NOT NULL, selections_key TEXT NOT NULL, projection_json TEXT NOT NULL, updated_at TEXT NOT NULL,
			PRIMARY KEY (target, selections_key)) STRICT`,
		`INSERT INTO target_projections VALUES ('example', '', '{"kept":1}', '1')`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		s, err := Open(t.Context(), dir, nil)
		if err != nil {
			t.Fatal(err)
		}
		if upgraded, err := s.Session(t.Context(), "session-1"); err != nil || upgraded.ACPSessionID != "agent-1" || upgraded.PendingHandoffFrom != "" {
			t.Errorf("session = %+v, %v", upgraded, err)
		}
		projections, err := s.TargetProjections(t.Context())
		if want := []TargetProjection{{Target: "example", Projection: json.RawMessage(`{"kept":1}`)}}; err != nil || !reflect.DeepEqual(projections, want) {
			t.Errorf("projections = %+v, %v", projections, err)
		}
		if err := s.Update(t.Context(), func(tx *Tx) error {
			return tx.SaveTargetProjection(TargetProjection{Host: "remote-box", Target: "example", Projection: json.RawMessage(`{}`)})
		}); err != nil {
			t.Error(err)
		}
		if err := s.Update(t.Context(), func(tx *Tx) error { return tx.ClearHostProjections("remote-box") }); err != nil {
			t.Error(err)
		}
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestHostsAreOrderedAndConstrained(t *testing.T) {
	s := open(t, nil)
	save := func(host Host) error {
		return s.Update(t.Context(), func(tx *Tx) error {
			_, err := tx.SaveHost(host)
			return err
		})
	}
	for _, host := range []Host{
		{ID: "b", Name: "Same", Address: "b.example.test"},
		{ID: "z", Name: "Alpha", Address: "z.example.test"},
		{ID: "a", Name: "Same", Address: "old.example.test"},
		{ID: "a", Name: "Same", Address: "a.example.test", ScratchDir: "/srv/scratch"},
	} {
		if err := save(host); err != nil {
			t.Fatal(err)
		}
	}
	for _, invalid := range []Host{{Name: "x", Address: "x"}, {ID: "x", Address: "x"}, {ID: "x", Name: "x"}, {ID: "x", Name: "x", Address: "-oProxyCommand=x"}} {
		if save(invalid) == nil {
			t.Errorf("%+v was stored", invalid)
		}
	}
	snapshot, err := s.Snapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, host := range snapshot.Hosts {
		ids = append(ids, host.ID)
	}
	if !reflect.DeepEqual(ids, []string{"", "z", "a", "b"}) || !snapshot.Hosts[0].Local || snapshot.Hosts[2].Address != "a.example.test" || snapshot.Hosts[2].Local {
		t.Errorf("hosts = %+v", snapshot.Hosts)
	}
	remove := func(id string) error {
		return s.Update(t.Context(), func(tx *Tx) error { return tx.RemoveHost(id) })
	}
	if err := remove("a"); err != nil {
		t.Fatal(err)
	}
	if err := remove("a"); !errors.Is(err, ErrHostNotFound) {
		t.Errorf("second removal = %v", err)
	}
	if _, err := s.Host(t.Context(), "a"); !errors.Is(err, ErrHostNotFound) {
		t.Errorf("removed host = %v", err)
	}
}

func TestQueueKeepsOrderAndQuotes(t *testing.T) {
	var last Event
	s := open(t, func(events []Event) { last = events[len(events)-1] })
	create(t, s, session("session-1"))
	quoted := Prompt{Text: "second", Quotes: []Quote{{SourceID: "m1", Kind: "message", EndOffset: 3, Excerpt: "abc"}}}
	replace := func(items ...QueueItem) {
		t.Helper()
		if err := s.Update(t.Context(), func(tx *Tx) error { return tx.ReplaceQueue("session-1", items) }); err != nil {
			t.Fatal(err)
		}
	}
	replace(QueueItem{ID: "a", Prompt: Prompt{Text: "first"}}, QueueItem{ID: "b", Prompt: quoted})
	snapshot, err := s.Snapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	stored := snapshot.Queues["session-1"]
	if len(stored) != 2 || stored[0].ID != "a" || !reflect.DeepEqual(stored[1].Prompt, quoted) || stored[1].Position != 1 {
		t.Fatalf("queue = %+v", stored)
	}
	replace(stored[1], stored[0])
	if last.Kind != QueueUpdated || last.InHandoff || !strings.Contains(string(last.Payload), `"id":"b","sessionId":"session-1","position":0`) {
		t.Errorf("event = %+v %s", last, last.Payload)
	}
	replace()
	if string(last.Payload) != `{"items":[]}` {
		t.Errorf("drained = %s", last.Payload)
	}
	if page := s.transcript(t, 0, 0); len(page.Events) != 0 {
		t.Errorf("queue changes reached the transcript: %+v", page.Events)
	}
}

func handoffTurnEvents(id, question, answer string) []NewEvent {
	return []NewEvent{
		{TurnID: id, Kind: TurnStarted},
		{TurnID: id, Kind: UserMessage, SearchText: question, Payload: Prompt{Text: question}},
		{TurnID: id, Kind: AgentThought, Payload: TextPayload{Content: TextContent{Text: "private reasoning"}}},
		{TurnID: id, Kind: ToolCall, Payload: map[string]string{"toolCallId": "run", "kind": "execute", "title": "Terminal", "status": "pending"}},
		{TurnID: id, Kind: ToolUpdate, Payload: map[string]any{"toolCallId": "run", "_meta": "partial output"}},
		{TurnID: id, Kind: ToolUpdate, Outcome: true, Payload: map[string]any{"toolCallId": "run", "title": "go test ./...", "status": "failed", "_meta": "full output"}},
		{TurnID: id, Kind: AgentMessage, SearchText: answer, Payload: TextPayload{Content: TextContent{Text: answer}}},
		{TurnID: id, Kind: TurnCompleted},
	}
}

func TestHandoffPreviewSummarizesHandoffEvents(t *testing.T) {
	s := open(t, nil)
	create(t, s, session("session-1"))
	remote := session("remote")
	remote.Host = "remote-box"
	create(t, s, remote)
	preview := func(id string, limit int) HandoffPreview {
		t.Helper()
		got, err := s.HandoffPreview(t.Context(), id, limit)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if empty := preview("session-1", HandoffBytes); empty.Summary != "" || empty.Turns != 0 {
		t.Errorf("empty = %+v", empty)
	}

	record(t, s, handoffTurnEvents("a", "first question", "first answer")...)
	record(t, s, NewEvent{TurnID: "b", Kind: HandoffRecorded, Payload: Handoff{FromTarget: "one", ToTarget: "two", Summary: "nested summary"}})
	record(t, s, handoffTurnEvents("b", "second question", "second answer")...)
	got := preview("session-1", HandoffBytes)
	if got.Turns != 2 || got.Truncated {
		t.Errorf("preview = %+v", got)
	}
	at := -1
	for _, wanted := range []string{"chaldea search --session session-1", "User:\nfirst question", "- execute go test ./... (failed)", "Assistant:\nfirst answer", "Handed off from one to two.", "second question", "second answer"} {
		next := strings.Index(got.Summary, wanted)
		if next <= at {
			t.Errorf("%q is missing or out of order in\n%s", wanted, got.Summary)
		}
		at = next
	}
	for _, hidden := range []string{"private reasoning", "partial output", "full output", "nested summary"} {
		if strings.Contains(got.Summary, hidden) {
			t.Errorf("preview contains %q", hidden)
		}
	}

	long := handoffTurnEvents("remote-turn", strings.Repeat("長", 4000), "done")
	for i := range long {
		long[i].SessionID = "remote"
	}
	record(t, s, long...)
	if summary := preview("remote", HandoffBytes).Summary; strings.Contains(summary, "chaldea search") || !strings.Contains(summary, "done") {
		t.Errorf("remote preview = %s", summary)
	}

	for limit := 400; limit < 1500; limit += 37 {
		bounded := preview("remote", limit)
		if len(bounded.Summary) > limit || !bounded.Truncated || !utf8.ValidString(bounded.Summary) {
			t.Fatalf("%d bytes for a limit of %d", len(bounded.Summary), limit)
		}
	}
	if recent := preview("session-1", 430); recent.Turns != 1 || !recent.Truncated || strings.Contains(recent.Summary, "first question") {
		t.Errorf("recent = %+v", recent)
	}

	record(t, s, NewEvent{Kind: SessionUpdated, Payload: map[string]bool{"contextReset": true, "cleared": true}})
	if cleared := preview("session-1", HandoffBytes); cleared.Summary != "" {
		t.Errorf("cleared = %+v", cleared)
	}
}

func TestSearchEventsStaysInTheSession(t *testing.T) {
	s := open(t, nil)
	create(t, s, session("session-1"), "The Resize handler drops 描画 events", "unrelated")
	create(t, s, session("session-2"), "resize elsewhere")
	for query, want := range map[string]int{"resize": 1, "描画": 1, "resize drops": 1, "resize missing": 0, " ": 0} {
		matches, err := s.SearchEvents(t.Context(), "session-1", query, 10)
		if err != nil || len(matches) != want {
			t.Errorf("%q = %+v, %v", query, matches, err)
		}
		if want == 1 && matches[0].Excerpt != "The Resize handler drops 描画 events" {
			t.Errorf("excerpt = %q", matches[0].Excerpt)
		}
	}
}

func TestQuotesAreUnambiguousForTheAgent(t *testing.T) {
	prompt := Prompt{Text: "Why?", Quotes: []Quote{{SourceID: "m1", Kind: "message", Title: "Plan\n\"x\"", StartOffset: 2, EndOffset: 9, Excerpt: "one\nQuote 2 from", Comment: "unclear\npart"}}}
	want := "Quote 1 from message \"Plan\\n\\\"x\\\"\" (source \"m1\", characters 2-9):\n> one\n> Quote 2 from\nComment on quote 1:\n  unclear\n  part\n\nWhy?"
	if got := prompt.AgentText(); got != want {
		t.Errorf("got %q", got)
	}
	for _, invalid := range []Prompt{{Text: " "}, {Quotes: []Quote{{}}}, {Quotes: []Quote{{Excerpt: "x", StartOffset: 2, EndOffset: 1}}}} {
		if invalid.Validate() == nil {
			t.Errorf("%+v was accepted", invalid)
		}
	}
}

func TestPromptSegmentsFollowQuoteReferences(t *testing.T) {
	quotes := []Quote{{Excerpt: "one"}, {Excerpt: "two"}}
	for text, want := range map[string]string{
		"Compare both.":                        "<one><two>Compare both.",
		"Replace [Quote 1] with [Quote 2]":     "Replace <one> with <two>",
		"[Quote 2] beats [Quote 2], [Quote 3]": "<one><two> beats [Quote 2], [Quote 3]",
		"":                                     "<one><two>",
	} {
		var got strings.Builder
		for _, segment := range (Prompt{Text: text, Quotes: quotes}).Segments() {
			if segment.Quote != nil {
				got.WriteString("<" + segment.Quote.Excerpt + ">")
			}
			got.WriteString(segment.Text)
		}
		if got.String() != want {
			t.Errorf("%q = %q, want %q", text, got.String(), want)
		}
	}
}

func TestPromptThenRenumbersQuoteReferences(t *testing.T) {
	first := Prompt{Text: "Explain [Quote 1]", Quotes: []Quote{{Excerpt: "one"}}}
	second := Prompt{Text: "Replace [Quote 2] with [Quote 1], not [Quote 3]", Quotes: []Quote{{Excerpt: "two"}, {Excerpt: "three"}}}
	joined := first.Then(second)
	if want := "Explain [Quote 1]\n\nReplace [Quote 3] with [Quote 2], not [Quote 3]"; joined.Text != want {
		t.Errorf("text = %q, want %q", joined.Text, want)
	}
	if len(joined.Quotes) != 3 || joined.Quotes[2].Excerpt != "three" || len(first.Quotes) != 1 {
		t.Errorf("quotes = %+v", joined.Quotes)
	}
	for _, blank := range []Prompt{first.Then(Prompt{Quotes: second.Quotes}), (Prompt{Quotes: second.Quotes}).Then(Prompt{Text: "Explain [Quote 1]"})} {
		if blank.Text != "Explain [Quote 1]" {
			t.Errorf("text = %q", blank.Text)
		}
	}
}
