package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"testing"
)

func open(t *testing.T, observer CommitObserver) *Store {
	t.Helper()
	s, err := Open(t.Context(), t.TempDir(), observer)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	})
	return s
}

func session(id string) Session {
	return Session{
		ID: id, Kind: KindMain, Target: "example", Cwd: "/workspace/demo-app",
		Status: StatusIdle, Lifecycle: LifecycleActive, Config: json.RawMessage(`{}`),
	}
}

func create(t *testing.T, s *Store, created Session, texts ...string) {
	t.Helper()
	if err := s.Update(t.Context(), func(tx *Tx) error {
		if _, err := tx.CreateSession(created); err != nil {
			return err
		}
		for _, text := range texts {
			if err := tx.Append(NewEvent{SessionID: created.ID, Kind: UserMessage, SearchText: text, Payload: map[string]string{"text": text}}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestPragmas(t *testing.T) {
	s := open(t, nil)
	for pragma, want := range map[string]string{"journal_mode": "wal", "synchronous": "1", "foreign_keys": "1", "busy_timeout": "5000"} {
		var got string
		if err := s.writer.QueryRow("PRAGMA " + pragma).Scan(&got); err != nil || got != want {
			t.Errorf("%s = %q, %v; want %q", pragma, got, err, want)
		}
	}
	rows, err := s.reader.Query(`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' AND strict = 0`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		t.Errorf("%s is not STRICT", name)
	}
}

func TestApplyIsIdempotentAndGapless(t *testing.T) {
	const requests, attempts = 40, 3
	var observed []int64
	s := open(t, func(events []Event) {
		for _, event := range events {
			observed = append(observed, event.Seq)
		}
	})
	create(t, s, session("session-1"))

	var wg sync.WaitGroup
	var mu sync.Mutex
	applied := 0
	for request := range requests {
		for range attempts {
			wg.Go(func() {
				ok, err := s.Apply(t.Context(), fmt.Sprintf("request-%d", request), func(tx *Tx) error {
					for range 2 {
						if err := tx.Append(NewEvent{SessionID: "session-1", Kind: SessionUpdated, Payload: request}); err != nil {
							return err
						}
					}
					return nil
				})
				if err != nil {
					t.Error(err)
				}
				if ok {
					mu.Lock()
					applied++
					mu.Unlock()
				}
			})
		}
		wg.Go(func() {
			failure := errors.New("rejected")
			_, err := s.Apply(t.Context(), fmt.Sprintf("rejected-%d", request), func(tx *Tx) error {
				if err := tx.Append(NewEvent{Kind: SessionUpdated, Payload: nil}); err != nil {
					return err
				}
				return failure
			})
			if !errors.Is(err, failure) {
				t.Errorf("err = %v", err)
			}
		})
	}
	wg.Wait()

	if applied != requests {
		t.Errorf("applied = %d, want %d", applied, requests)
	}
	events, err := s.EventsAfter(t.Context(), 0, 1000)
	if err != nil || len(events) != 2*requests || len(observed) != len(events) {
		t.Fatalf("stored %d, observed %d, %v", len(events), len(observed), err)
	}
	for i, event := range events {
		if want := int64(i + 1); event.Seq != want || observed[i] != want {
			t.Fatalf("position %d stored %d observed %d", i, event.Seq, observed[i])
		}
	}
	if rejected, err := s.Applied(t.Context(), "rejected-1"); err != nil || rejected {
		t.Errorf("rejected request was recorded: %v, %v", rejected, err)
	}
}

func TestCwdIsImmutable(t *testing.T) {
	s := open(t, nil)
	create(t, s, session("session-1"))
	if _, err := s.writer.Exec(`UPDATE sessions SET cwd = '/workspace/other'`); err == nil {
		t.Error("cwd changed")
	}
}

func TestSearch(t *testing.T) {
	s := open(t, nil)
	create(t, s, session("streaming"), "回答のストリーミング描画を高速化する", "internal/acp/client.go を修正")
	auth := session("auth")
	auth.Title = "認証の設定"
	create(t, s, auth, `Pty::set_size は "quoted" 100%_ok です`)
	create(t, s, session("db"), "DB の設定を見直す", "100 percent ok, 100xyok")
	devbox := session("devbox")
	devbox.Host = "devbox"
	create(t, s, devbox, `back\slash`)

	for _, tt := range []struct {
		query string
		want  []string
	}{
		{"ストリーミング描画", []string{"streaming"}},
		{"描画", []string{"streaming"}},
		{"認証", []string{"auth"}},
		{"設定", []string{"db", "auth"}},
		{"認証の設定", []string{"auth"}},
		{"DB", []string{"db"}},
		{"internal/acp/client.go", []string{"streaming"}},
		{"Pty::set_size", []string{"auth"}},
		{"100%_ok", []string{"auth"}},
		{"%_", []string{"auth"}},
		{"%", []string{"auth"}},
		{"_", []string{"auth"}},
		{`"quoted"`, []string{"auth"}},
		{`\`, []string{"devbox"}},
		{"devbox", []string{"devbox"}},
		{"demo_app", []string{}},
		{"DB 設定", []string{"db"}},
		{"設定　percent", []string{"db"}},
		{"描画 設定", []string{}},
		{"描画 client.go", []string{"streaming"}},
		{"AND OR NOT", []string{}},
		{`"`, []string{"auth"}},
		{`"""`, []string{}},
		{"foo* (bar) -baz:^", []string{}},
		{"  ", []string{}},
		{"\x00", []string{}},
	} {
		t.Run(tt.query, func(t *testing.T) {
			got, err := s.Search(t.Context(), tt.query)
			if err != nil || !reflect.DeepEqual(got, tt.want) {
				t.Errorf("got %q, %v; want %q", got, err, tt.want)
			}
		})
	}
}

func TestTurnTextJoinsChunksInOrder(t *testing.T) {
	s := open(t, nil)
	var text string
	if err := s.Update(t.Context(), func(tx *Tx) error {
		for _, chunk := range []string{"ストリー", "ミング", "描画"} {
			if err := tx.Append(NewEvent{SessionID: "s", TurnID: "t", Kind: AgentMessageChunk, Payload: map[string]any{"content": map[string]string{"text": chunk}}}); err != nil {
				return err
			}
		}
		if err := tx.Append(NewEvent{SessionID: "s", TurnID: "t", Kind: AgentMessageChunk, Payload: map[string]any{"content": map[string]string{"type": "image"}}}); err != nil {
			return err
		}
		var err error
		text, err = tx.TurnText("s", "t")
		return err
	}); err != nil || text != "ストリーミング描画" {
		t.Errorf("text = %q, %v", text, err)
	}
}

func TestSettingsSurviveReopen(t *testing.T) {
	dir := t.TempDir()
	first, err := Open(t.Context(), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := first.Update(t.Context(), func(tx *Tx) error {
		return errors.Join(
			tx.SaveDraft("new", json.RawMessage(`{"text":"old"}`)),
			tx.SaveDraft("new", json.RawMessage(`{"text":"下書き"}`)),
			tx.SaveDraft("sent", json.RawMessage(`{}`)),
			tx.DeleteDraft("sent"),
			tx.SavePreference("defaultTarget", json.RawMessage(`"first"`)),
			tx.SavePreference("defaultTarget", json.RawMessage(`"example"`)),
		)
	}); err != nil {
		t.Fatal(err)
	}
	create(t, first, session("session-1"), "one")
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}

	second, err := Open(t.Context(), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	snapshot, err := second.Snapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Seq != 1 || len(snapshot.Sessions) != 1 || snapshot.Sessions[0].AdditionalDirectories == nil {
		t.Errorf("snapshot = %+v", snapshot)
	}
	if want := map[string]json.RawMessage{"new": json.RawMessage(`{"text":"下書き"}`)}; !reflect.DeepEqual(snapshot.Drafts, want) {
		t.Errorf("drafts = %s", snapshot.Drafts)
	}
	if want := map[string]json.RawMessage{"defaultTarget": json.RawMessage(`"example"`)}; !reflect.DeepEqual(snapshot.Preferences, want) {
		t.Errorf("preferences = %s", snapshot.Preferences)
	}
	if value, found, err := second.Preference(t.Context(), "defaultTarget"); err != nil || !found || string(value) != `"example"` {
		t.Errorf("preference = %s, %v, %v", value, found, err)
	}
	if _, found, err := second.Preference(t.Context(), "missing"); err != nil || found {
		t.Errorf("missing preference = %v, %v", found, err)
	}
}

func TestTargetProjectionsAreReplacedAndCleared(t *testing.T) {
	s := open(t, nil)
	stored := func() map[string]string {
		t.Helper()
		projections, err := s.TargetProjections(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		found := map[string]string{}
		for _, p := range projections {
			found[p.Target+p.SelectionsKey] = string(p.Projection)
		}
		return found
	}
	save := func(tx *Tx, target, key, projection string) error {
		return tx.SaveTargetProjection(TargetProjection{Target: target, SelectionsKey: key, Projection: json.RawMessage(projection)})
	}
	if err := s.Update(t.Context(), func(tx *Tx) error {
		return errors.Join(
			save(tx, "first", "", `{"old":1}`),
			save(tx, "first", "", `{"new":1}`),
			save(tx, "first", `{"model":"large"}`, `{}`),
			save(tx, "second", "", `{}`),
		)
	}); err != nil {
		t.Fatal(err)
	}
	if want := map[string]string{"first": `{"new":1}`, `first{"model":"large"}`: `{}`, "second": `{}`}; !reflect.DeepEqual(stored(), want) {
		t.Errorf("stored = %v", stored())
	}
	if err := s.Update(t.Context(), func(tx *Tx) error { return tx.ClearTargetProjections("", "first") }); err != nil {
		t.Fatal(err)
	}
	if want := map[string]string{"second": `{}`}; !reflect.DeepEqual(stored(), want) {
		t.Errorf("stored = %v", stored())
	}
}
