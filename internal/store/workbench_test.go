package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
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
		`CREATE TABLE hosts (
			id TEXT PRIMARY KEY CHECK (id <> ''), name TEXT NOT NULL CHECK (name <> ''),
			address TEXT NOT NULL CHECK (address <> '' AND address NOT LIKE '-%'), scratch_dir TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT`,
		`INSERT INTO hosts VALUES ('devbox', 'Devbox', 'devbox.example.test', '/srv/scratch', '1', '1')`,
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
		if upgraded, err := s.Session(t.Context(), "session-1"); err != nil || upgraded.ACPSessionID != "agent-1" || upgraded.PendingHandoffFrom != "" || upgraded.PendingHandoffSession != "" {
			t.Errorf("session = %+v, %v", upgraded, err)
		}
		if host, err := s.Host(t.Context(), "devbox"); err != nil || host.ScratchDir != "/srv/scratch" || host.Local || len(host.RepositoryCommand) != 0 || string(host.DefaultConfig) != "{}" {
			t.Errorf("host = %+v, %v", host, err)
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
	if snapshot.Hosts[0].Name != "Local" || string(snapshot.Hosts[0].DefaultConfig) != "{}" {
		t.Errorf("local = %+v", snapshot.Hosts[0])
	}
	local := Host{
		Name: "Local", ScratchDir: "/srv/local", RepositoryCommand: []string{"list-repositories"}, WorktreeCommand: []string{"git", "wt", "{branch}"},
		DefaultTarget: "example", DefaultConfig: json.RawMessage(`{"model":"large"}`),
	}
	if err := save(local); err != nil {
		t.Fatal(err)
	}
	saved, err := s.Host(t.Context(), "")
	if local.Local, local.CreatedAt, local.UpdatedAt = true, saved.CreatedAt, saved.UpdatedAt; err != nil || !reflect.DeepEqual(saved, local) {
		t.Errorf("local = %+v, %v", saved, err)
	}
	remove := func(id string) error {
		return s.Update(t.Context(), func(tx *Tx) error { return tx.RemoveHost(id) })
	}
	if err := remove(""); !errors.Is(err, ErrHostNotFound) {
		t.Errorf("removing the local host = %v", err)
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
	mixed := NewPrompt(PromptPart{Text: "second "}, PromptPart{Quote: &Quote{SourceID: "m1", Kind: "message", EndOffset: 3, Excerpt: "abc"}}, PromptPart{Text: " half"})
	replace := func(items ...QueueItem) {
		t.Helper()
		if err := s.Update(t.Context(), func(tx *Tx) error { return tx.ReplaceQueue("session-1", items) }); err != nil {
			t.Fatal(err)
		}
	}
	replace(QueueItem{ID: "a", Prompt: TextPrompt("first")}, QueueItem{ID: "b", Prompt: mixed})
	snapshot, err := s.Snapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	stored := snapshot.Queues["session-1"]
	if len(stored) != 2 || stored[0].ID != "a" || !reflect.DeepEqual(stored[1].Prompt, mixed) || stored[1].Position != 1 {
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
		{TurnID: id, Kind: UserMessage, SearchText: question, Payload: TextPrompt(question)},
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
	for _, wanted := range []string{"`history_search` and `history_read` (`sessionId: \"session-1\"`), and attachments with `attachment_read`", "User:\nfirst question", "- execute go test ./... (failed)", "Assistant:\nfirst answer", "Handed off from one to two.", "second question", "second answer"} {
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
	if summary := preview("remote", HandoffBytes).Summary; !strings.Contains(summary, "`sessionId: \"remote\"`") || !strings.Contains(summary, "done") {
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
}

func TestSnapshotsHoldTheLatestArtifactsOfEverySession(t *testing.T) {
	s := open(t, nil)
	register := func(sessionID, id string, revision int) NewEvent {
		return NewEvent{SessionID: sessionID, Kind: ArtifactRegistered, Payload: map[string]any{"artifactId": id, "kind": "widget", "title": id, "revision": revision}}
	}
	record(t, s, register("one", "a", 1), register("two", "a", 1), register("one", "b", 1), NewEvent{SessionID: "one", Kind: TurnStarted}, register("one", "a", 2))
	describe := func(artifacts []Artifact) string {
		var found []string
		for _, artifact := range artifacts {
			found = append(found, fmt.Sprintf("%s/%s@%d", artifact.SessionID, artifact.ID, artifact.Revision))
		}
		return strings.Join(found, " ")
	}
	snapshot, err := s.Snapshot(t.Context())
	if err != nil || describe(snapshot.Artifacts) != "two/a@1 one/b@1 one/a@2" {
		t.Errorf("snapshot = %s, %v", describe(snapshot.Artifacts), err)
	}
	own, err := s.Artifacts(t.Context(), "one")
	if err != nil || describe(own) != "one/a@2 one/b@1" {
		t.Errorf("own = %s, %v", describe(own), err)
	}
	if artifact, err := s.Artifact(t.Context(), "two", "a"); err != nil || artifact.Revision != 1 || artifact.SessionID != "two" {
		t.Errorf("artifact = %+v, %v", artifact, err)
	}
	if _, err := s.Artifact(t.Context(), "two", "b"); !errors.Is(err, ErrArtifactNotFound) {
		t.Errorf("missing = %v", err)
	}
	if plan := queryPlan(t, s, latestArtifacts); !strings.Contains(plan, "events_of_artifacts") {
		t.Errorf("plan = %s", plan)
	}
}

func queryPlan(t *testing.T, s *Store, query string, arguments ...any) string {
	t.Helper()
	rows, err := s.reader.QueryContext(t.Context(), `EXPLAIN QUERY PLAN `+query, arguments...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(plan, "\n")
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
	prompt := NewPrompt(PromptPart{Quote: &Quote{SourceID: "m1", Kind: "message", Title: "Plan\n\"x\"", StartOffset: 2, EndOffset: 9, Excerpt: "one\nQuote 2 from", Comment: "unclear\npart"}}, PromptPart{Text: "Why?"})
	want := "Quote 1 from message \"Plan\\n\\\"x\\\"\" (source \"m1\", characters 2-9):\n> one\n> Quote 2 from\nComment on quote 1:\n  unclear\n  part\n\nWhy?"
	if got := prompt.AgentText(); got != want {
		t.Errorf("got %q", got)
	}
	for _, invalid := range []Prompt{TextPrompt(" "), NewPrompt(PromptPart{Quote: &Quote{}}), NewPrompt(PromptPart{Quote: &Quote{Excerpt: "x", StartOffset: 2, EndOffset: 1}})} {
		if invalid.Validate() == nil {
			t.Errorf("%+v was accepted", invalid)
		}
	}
}

func quoted(excerpt string) PromptPart { return PromptPart{Quote: &Quote{Excerpt: excerpt}} }

func written(text string) PromptPart { return PromptPart{Text: text} }

func TestPromptPartsSurviveStorage(t *testing.T) {
	for _, parts := range [][]PromptPart{
		{},
		{written("[Quote 1]")},
		{quoted("one"), written("[Quote 2] \n\n"), quoted("two"), quoted("[Quote 1]"), written(" 🧭[Quote 1]")},
		{written("\n\n"), quoted("one"), written("\n\n"), quoted("one")},
		{written("👩‍👩‍👧 "), quoted("👍🏽"), written("  ")},
	} {
		prompt := NewPrompt(parts...)
		if !reflect.DeepEqual(prompt.Parts, parts) {
			t.Errorf("normalized = %+v, want %+v", prompt.Parts, parts)
		}
		encoded, err := json.Marshal(prompt)
		if err != nil {
			t.Fatal(err)
		}
		var decoded Prompt
		if err := json.Unmarshal(encoded, &decoded); err != nil || !reflect.DeepEqual(decoded, prompt) {
			t.Errorf("%s = %+v, %v", encoded, decoded, err)
		}
		if joined := prompt.Then(Prompt{}); !reflect.DeepEqual(joined, prompt) {
			t.Errorf("joined with nothing = %+v", joined)
		}
	}
	scattered := NewPrompt(written(""), written("a"), written(""), written("b"), quoted("one"), written(""), quoted("two"))
	if want := []PromptPart{written("ab"), quoted("one"), quoted("two")}; !reflect.DeepEqual(scattered.Parts, want) {
		t.Errorf("normalized = %+v", scattered.Parts)
	}
}

func TestPromptReadsEarlierShapes(t *testing.T) {
	for raw, want := range map[string][]PromptPart{
		`{"text":"hello"}`: {written("hello")},
		`{"text":"Replace [Quote 1]","quotes":[{"excerpt":"one"},{"excerpt":"two"}]}`: {quoted("one"), quoted("two"), written("Replace [Quote 1]")},
		`{"parts":[],"text":"hello"}`:                                        {written("hello")},
		`{"parts":[{"text":"a"},{"text":"b"},{"text":""}],"text":"ignored"}`: {written("ab")},
		`{}`: {},
	} {
		var prompt Prompt
		if err := json.Unmarshal([]byte(raw), &prompt); err != nil || !reflect.DeepEqual(prompt.Parts, want) {
			t.Errorf("%s = %+v, %v", raw, prompt.Parts, err)
		}
	}
	if err := json.Unmarshal([]byte(`{"parts":[{"text":"a","quote":{"excerpt":"b"}}]}`), new(Prompt)); err == nil {
		t.Error("an ambiguous part was accepted")
	}
}

func TestPromptRenderings(t *testing.T) {
	for _, tt := range []struct {
		parts   []PromptPart
		body    string
		summary string
	}{
		{[]PromptPart{quoted("one"), written(" "), quoted("two"), written("\nCompare both.")}, "Compare both.", "Compare both."},
		{[]PromptPart{written("Replace "), quoted("one"), written(" with "), quoted("two")}, "Replace [Quote 1] with [Quote 2]", "Replace “one” with “two”"},
		{[]PromptPart{quoted("one"), written("Explain "), quoted("two")}, "Explain [Quote 2]", "Explain “two”"},
		{[]PromptPart{quoted("one\n line"), written(" ")}, "", "one line"},
	} {
		prompt := NewPrompt(tt.parts...)
		blocks := strings.Split(prompt.AgentText(), "\n\n")
		if body := blocks[len(blocks)-1]; body != tt.body {
			t.Errorf("body = %q, want %q", body, tt.body)
		}
		if summary := prompt.Summary(); summary != tt.summary {
			t.Errorf("summary = %q, want %q", summary, tt.summary)
		}
	}
	joined := NewPrompt(written("Explain "), quoted("one")).Then(NewPrompt(written("Then "), quoted("two")))
	if body := joined.AgentText(); !strings.HasSuffix(body, "Explain [Quote 1]\n\nThen [Quote 2]") {
		t.Errorf("joined = %q", body)
	}
	command, rest := NewPrompt(quoted("one"), written(" /handoff  look at "), quoted("two")).SplitCommand()
	if want := []PromptPart{quoted("one"), written("look at "), quoted("two")}; command != "/handoff" || !reflect.DeepEqual(rest.Parts, want) {
		t.Errorf("command = %q, rest = %+v", command, rest.Parts)
	}
}

func TestReturnedQueueJoinsTheStoredDraft(t *testing.T) {
	var last Event
	s := open(t, func(events []Event) { last = events[len(events)-1] })
	create(t, s, session("session-1"))
	for _, tt := range []struct {
		draft string
		want  []PromptPart
	}{
		{"", nil},
		{`["typed ",{"id":"x","label":"y","quote":{"excerpt":"two"}},"."]`, []PromptPart{written("typed "), quoted("two"), written(".")}},
		{`{"parts":[{"text":"typed"}]}`, []PromptPart{written("typed")}},
		{`{"text":"typed","quotes":[{"excerpt":"two"}]}`, []PromptPart{quoted("two"), written("typed")}},
		{`"typed"`, []PromptPart{written("typed")}},
	} {
		queued := []PromptPart{written("Explain "), quoted("one")}
		if err := s.Update(t.Context(), func(tx *Tx) error {
			if tt.draft != "" {
				if err := tx.SaveDraft("session:session-1", json.RawMessage(tt.draft)); err != nil {
					return err
				}
			}
			if err := tx.ReplaceQueue("session-1", []QueueItem{{ID: "a", Prompt: NewPrompt(queued...)}}); err != nil {
				return err
			}
			return tx.ReturnQueue("session-1")
		}); err != nil {
			t.Fatal(err)
		}
		snapshot, err := s.Snapshot(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		var draft Prompt
		if err := json.Unmarshal(snapshot.Drafts["session:session-1"], &draft); err != nil {
			t.Fatal(err)
		}
		if want := NewPrompt(queued...).Then(NewPrompt(tt.want...)); !reflect.DeepEqual(draft, want) || len(snapshot.Queues) != 0 {
			t.Errorf("draft over %s = %+v, want %+v", tt.draft, draft, want)
		}
		if last.Kind != QueueUpdated || !strings.HasPrefix(string(last.Payload), `{"items":[],"returned":[{"parts":[{"text":"Explain "},{"quote":`) {
			t.Errorf("event = %s %s", last.Kind, last.Payload)
		}
	}
	seq := last.Seq
	if err := s.Update(t.Context(), func(tx *Tx) error { return tx.ReturnQueue("session-1") }); err != nil || last.Seq != seq {
		t.Errorf("an empty queue was announced: %v", err)
	}
}

func TestQueuedTextAndQuotesBecomeParts(t *testing.T) {
	directory := t.TempDir()
	s, err := Open(t.Context(), directory, nil)
	if err != nil {
		t.Fatal(err)
	}
	create(t, s, session("session-1"))
	for _, statement := range []string{
		`DROP TABLE queue_items`,
		`CREATE TABLE queue_items (
			id TEXT PRIMARY KEY CHECK (id <> ''), session_id TEXT NOT NULL REFERENCES sessions (id),
			position INTEGER NOT NULL CHECK (position >= 0), text TEXT NOT NULL,
			quotes_json TEXT NOT NULL CHECK (json_type(quotes_json) = 'array'), created_at TEXT NOT NULL,
			UNIQUE (session_id, position)) STRICT`,
		`INSERT INTO queue_items VALUES ('a', 'session-1', 0, 'why?', '[{"excerpt":"one"},{"excerpt":"two"}]', 'then'), ('b', 'session-1', 1, '', '[{"excerpt":"three"}]', 'then')`,
	} {
		if _, err := s.writer.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if s, err = Open(t.Context(), directory, nil); err != nil {
			t.Fatal(err)
		}
		snapshot, err := s.Snapshot(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		items := snapshot.Queues["session-1"]
		if len(items) != 2 || !reflect.DeepEqual(items[0].Prompt.Parts, []PromptPart{quoted("one"), quoted("two"), written("why?")}) ||
			!reflect.DeepEqual(items[1].Prompt.Parts, []PromptPart{quoted("three")}) || items[0].CreatedAt != "then" {
			t.Errorf("queue = %+v", items)
		}
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
