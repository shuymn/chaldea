package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/store"
)

func seedSession(t *testing.T, d *daemon, id string, chunks int) {
	t.Helper()
	if err := d.store.Update(t.Context(), func(tx *store.Tx) error {
		if _, err := tx.CreateSession(store.Session{
			ID: id, Kind: store.KindMain, Target: "example", Cwd: "/workspace/demo-app",
			Status: store.StatusIdle, Lifecycle: store.LifecycleActive, Config: json.RawMessage(`{}`),
		}); err != nil {
			return err
		}
		for index := range chunks {
			payload := map[string]any{"content": map[string]string{"type": "text", "text": fmt.Sprintf("%s-%d ", id, index)}}
			if err := tx.Append(store.NewEvent{SessionID: id, TurnID: "turn-" + id, Kind: store.AgentMessageChunk, Payload: payload}); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestBootstrapCarriesOnlyTheRequestedTranscript(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	for index := range 20 {
		seedSession(t, d, fmt.Sprintf("background-%d", index), 200)
	}
	seedSession(t, d, "selected", 3)
	s := d.open(0, "selected")
	page := s.bootstrap.InitialTranscript
	if page == nil || page.SessionID != "selected" || len(page.Events) != 1 || page.Events[0].Kind != store.AgentMessage || page.Live == nil {
		t.Fatalf("initial transcript = %+v", page)
	}
	if !strings.Contains(string(page.Events[0].Payload), "selected-0 selected-1 selected-2 ") {
		t.Errorf("event = %s", page.Events[0].Payload)
	}

	answer := d.query("session.transcript", map[string]any{"sessionId": "background-7", "limit": 1})
	var transcript acp.Transcript
	if err := json.Unmarshal(answer.Data, &transcript); err != nil || transcript.SessionID != "background-7" || len(transcript.Events) != 1 {
		t.Errorf("transcript = %+v, %v", transcript, err)
	}
	if missing := d.query("session.transcript", map[string]string{"sessionId": "missing"}); missing.Error == "" {
		t.Errorf("missing = %+v", missing)
	}
	if status, _ := d.post("query", "session.transcript", map[string]string{"sessionId": "selected"}); status != http.StatusBadRequest {
		t.Errorf("a query sent as a command = %d", status)
	}
	d.command("preferences.save", map[string]any{"key": "seen", "value": true})
	if first := s.read(); first.Type != "events" || len(first.Events) != 1 || first.Events[0].Kind != store.PreferencesUpdated {
		t.Errorf("the first frame after the queries = %+v", first)
	}
	if unknown := d.open(0, "missing").bootstrap; unknown.InitialTranscript != nil {
		t.Errorf("initial transcript = %+v", unknown.InitialTranscript)
	}
}

func TestJoiningMidTurnShowsStreamedText(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	id := s.created().ID
	d.command("session.prompt", prompt(id, "wait"))
	streamed := s.untilLive(store.AgentMessageChunk)

	joined := d.open(0, id)
	if live := joined.bootstrap.InitialTranscript.Live; len(live) != 1 || string(live[0].Payload) != string(streamed.Payload) {
		t.Errorf("live = %+v", live)
	}
	resumed := d.connect(joined.bootstrap.Seq)
	if live := resumed.untilLive(store.AgentMessageChunk); string(live.Payload) != string(streamed.Payload) {
		t.Errorf("live = %+v", live)
	}
	d.command("session.cancel", map[string]string{"sessionId": id})
	joined.until(store.AgentMessage)
	joined.until(store.TurnCompleted)
}
