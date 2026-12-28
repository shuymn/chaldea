package store

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"testing"
)

func record(t *testing.T, s *Store, events ...NewEvent) {
	t.Helper()
	if err := s.Update(t.Context(), func(tx *Tx) error {
		for _, event := range events {
			if event.SessionID == "" {
				event.SessionID = "session-1"
			}
			if err := tx.Append(event); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func chunk(kind Kind, turnID, messageID, text string) NewEvent {
	return NewEvent{TurnID: turnID, Kind: kind, Payload: map[string]any{
		"messageId": messageID, "content": map[string]string{"type": "text", "text": text},
	}}
}

func (s *Store) transcript(t *testing.T, beforeSeq int64, maxTurns int) TranscriptPage {
	t.Helper()
	page, err := s.SessionTranscript(t.Context(), "session-1", beforeSeq, maxTurns)
	if err != nil {
		t.Fatal(err)
	}
	return page
}

func TestTranscriptCoalescesLegacyChunks(t *testing.T) {
	s := open(t, nil)
	create(t, s, session("session-1"))
	record(t, s,
		NewEvent{Kind: SessionCreated},
		NewEvent{TurnID: "a", Kind: TurnStarted},
		NewEvent{Kind: SessionUpdated},
		chunk(AgentThoughtChunk, "a", "", " \n"),
		chunk(AgentThoughtChunk, "a", "r1", "plan"),
		chunk(AgentThoughtChunk, "a", "r1", " it"),
		chunk(AgentThoughtChunk, "a", "r2", "then act"),
		chunk(AgentMessageChunk, "a", "", "ストリー"),
		chunk(AgentMessageChunk, "a", "m1", "ミング"),
		NewEvent{SessionID: "other", TurnID: "z", Kind: TurnStarted},
		chunk(AgentMessageChunk, "a", "", "描画"),
		chunk(AgentMessageChunk, "a", "m2", "second"),
		NewEvent{TurnID: "a", Kind: ToolCall, Payload: map[string]string{"toolCallId": "t"}},
		chunk(AgentMessageChunk, "a", "m2", "third"),
		chunk(AgentMessageChunk, "b", "m2", "other turn"),
		NewEvent{Kind: SessionUpdated},
		chunk(AgentThoughtChunk, "b", "", "  "),
	)
	page := s.transcript(t, 0, 0)
	if page.HasEarlier || page.BeforeSeq != 1 || page.Seq != 17 {
		t.Errorf("page = %+v", page)
	}
	type row struct {
		kind      Kind
		seq       int64
		messageID string
		text      string
	}
	var got []row
	for _, event := range page.Events {
		var payload TextPayload
		if err := json.Unmarshal(event.Payload, &payload); err != nil && event.Kind != TurnStarted {
			t.Fatal(err)
		}
		if event.InHandoff != event.Kind.InHandoff() {
			t.Errorf("handoff of %s = %t", event.Kind, event.InHandoff)
		}
		got = append(got, row{event.Kind, event.Seq, payload.MessageID, payload.Content.Text})
	}
	want := []row{
		{TurnStarted, 2, "", ""},
		{AgentThought, 7, "r2", "plan it\n\nthen act"},
		{AgentMessage, 11, "m1", "ストリーミング描画"},
		{AgentMessage, 12, "m2", "second"},
		{ToolCall, 13, "", ""},
		{AgentMessage, 14, "m2", "third"},
		{AgentMessage, 15, "m2", "other turn"},
	}
	if !slices.Equal(got, want) {
		t.Errorf("events = %+v, want %+v", got, want)
	}
}

func TestTranscriptPagesWholeTurns(t *testing.T) {
	s := open(t, nil)
	create(t, s, session("session-1"))
	for turn := range 6 {
		id := fmt.Sprint(turn)
		record(t, s,
			NewEvent{TurnID: id, Kind: TurnStarted},
			chunk(AgentMessage, id, "", "answer "+id),
			NewEvent{TurnID: id, Kind: TurnCompleted},
			NewEvent{Kind: NoticeReceived, Payload: id},
			NewEvent{SessionID: "other", TurnID: "other-" + id, Kind: TurnStarted},
		)
	}
	seqs := func(page TranscriptPage) []int64 {
		var seqs []int64
		for _, event := range page.Events {
			seqs = append(seqs, event.Seq)
		}
		return seqs
	}
	newest := s.transcript(t, 0, 3)
	if want := []int64{16, 17, 18, 19, 21, 22, 23, 24, 26, 27, 28, 29}; !newest.HasEarlier || newest.BeforeSeq != 16 || !slices.Equal(seqs(newest), want) {
		t.Errorf("newest = %v, earlier %t before %d", seqs(newest), newest.HasEarlier, newest.BeforeSeq)
	}
	oldest := s.transcript(t, newest.BeforeSeq, 3)
	if want := []int64{1, 2, 3, 4, 6, 7, 8, 9, 11, 12, 13, 14}; oldest.HasEarlier || oldest.BeforeSeq != 1 || !slices.Equal(seqs(oldest), want) {
		t.Errorf("oldest = %v, earlier %t before %d", seqs(oldest), oldest.HasEarlier, oldest.BeforeSeq)
	}
	if empty := s.transcript(t, 1, 3); empty.HasEarlier || empty.Events == nil || len(empty.Events) != 0 {
		t.Errorf("empty = %+v", empty)
	}
}

func TestTranscriptShowsResumptionsButNotSuspensions(t *testing.T) {
	s := open(t, nil)
	create(t, s, session("session-1"))
	record(t, s,
		NewEvent{TurnID: "a", Kind: TurnStarted},
		NewEvent{TurnID: "a", Kind: TurnSuspended, Payload: SuspendedTurn{Delivered: true}},
		NewEvent{TurnID: "a", Kind: TurnResumed},
	)
	var got []Kind
	for _, event := range s.transcript(t, 0, 0).Events {
		got = append(got, event.Kind)
	}
	if want := []Kind{TurnStarted, TurnResumed}; !slices.Equal(got, want) {
		t.Errorf("kinds = %v, want %v", got, want)
	}
	if TurnSuspended.InHandoff() || TurnResumed.InHandoff() {
		t.Error("a restart is part of handoffs")
	}
}

func TestOnlyASuspendedTurnIsResumable(t *testing.T) {
	carried := TextPrompt("carried")
	started := NewEvent{TurnID: "a", Kind: TurnStarted}
	asked := NewEvent{TurnID: "a", Kind: UserMessage, Payload: TextPrompt("first")}
	steered := NewEvent{TurnID: "a", Kind: UserMessage, Payload: TextPrompt("second")}
	called := NewEvent{TurnID: "a", Kind: ToolCall, Payload: map[string]string{"toolCallId": "t"}}
	updated := NewEvent{TurnID: "a", Kind: ToolUpdate, Payload: map[string]string{"toolCallId": "t", "status": "failed"}}
	delivered := NewEvent{TurnID: "a", Kind: TurnSuspended, Payload: SuspendedTurn{Delivered: true}}
	undelivered := NewEvent{TurnID: "a", Kind: TurnSuspended, Payload: SuspendedTurn{SinceSeq: 7, Undelivered: &carried}}
	resumed := NewEvent{TurnID: "a", Kind: TurnResumed}
	other := NewEvent{TurnID: "b", Kind: UserMessage, Payload: TextPrompt("other turn")}
	for name, tt := range map[string]struct {
		events    []NewEvent
		resumable bool
		prompt    string
		tools     int
		suspended SuspendedTurn
	}{
		"running":           {[]NewEvent{started, asked}, false, "", 0, SuspendedTurn{}},
		"delivered":         {[]NewEvent{started, asked, called, other, steered, updated, delivered}, true, "first\n\nsecond", 2, SuspendedTurn{Delivered: true}},
		"undelivered":       {[]NewEvent{started, asked, undelivered}, true, "first", 0, SuspendedTurn{SinceSeq: 7, Undelivered: &carried}},
		"undelivered twice": {[]NewEvent{started, asked, undelivered, resumed, undelivered}, true, "first", 0, SuspendedTurn{SinceSeq: 7, Undelivered: &carried}},
		"delivered after an undelivered suspension": {[]NewEvent{started, asked, undelivered, resumed, delivered}, true, "first", 0, SuspendedTurn{Delivered: true}},
		"crashed after resuming":                    {[]NewEvent{started, asked, delivered, resumed}, false, "", 0, SuspendedTurn{}},
		"suspended a second time":                   {[]NewEvent{started, asked, delivered, resumed, delivered}, true, "first", 0, SuspendedTurn{Delivered: true}},
		"crashed after resuming a second time":      {[]NewEvent{started, asked, delivered, resumed, delivered, resumed}, false, "", 0, SuspendedTurn{}},
	} {
		t.Run(name, func(t *testing.T) {
			s := open(t, nil)
			create(t, s, session("session-1"))
			record(t, s, tt.events...)
			if err := s.Update(t.Context(), func(tx *Tx) error {
				turn, resumable, err := tx.InterruptedTurn("session-1", "a")
				if err != nil {
					return err
				}
				if resumable != tt.resumable || turn.Prompt.AgentText() != tt.prompt || len(turn.Tools) != tt.tools || (turn.StartedAt != "") != tt.resumable || (turn.StartSeq > 0) != tt.resumable || !reflect.DeepEqual(turn.Suspended, tt.suspended) {
					t.Errorf("turn = %+v, %t", turn, resumable)
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestStoppedTurnSeqReadsTheLatestTurn(t *testing.T) {
	event := func(turnID string, kind Kind, reason string) NewEvent {
		return NewEvent{TurnID: turnID, Kind: kind, Payload: map[string]string{"error": reason}}
	}
	for name, tt := range map[string]struct {
		events     []NewEvent
		stopped    bool
		unfinished string
	}{
		"never started":        {nil, false, ""},
		"running":              {[]NewEvent{event("a", TurnStarted, "")}, false, "a"},
		"completed":            {[]NewEvent{event("a", TurnStarted, ""), event("a", TurnCompleted, "")}, false, ""},
		"failed otherwise":     {[]NewEvent{event("a", TurnStarted, ""), event("a", TurnFailed, "crashed")}, false, ""},
		"stopped":              {[]NewEvent{event("a", TurnStarted, ""), event("a", TurnFailed, "stopped")}, true, ""},
		"stopped before":       {[]NewEvent{event("a", TurnStarted, ""), event("a", TurnFailed, "stopped"), event("b", TurnStarted, "")}, false, "b"},
		"stopped after others": {[]NewEvent{event("a", TurnStarted, ""), event("a", TurnCompleted, ""), event("b", TurnStarted, ""), event("b", TurnFailed, "stopped")}, true, ""},
	} {
		t.Run(name, func(t *testing.T) {
			s := open(t, nil)
			create(t, s, session("session-1"))
			record(t, s, tt.events...)
			want := int64(0)
			if tt.stopped {
				events, err := s.EventsAfter(t.Context(), 0, 100)
				if err != nil {
					t.Fatal(err)
				}
				want = events[len(events)-1].Seq
			}
			if seq, err := s.StoppedTurnSeq(t.Context(), "session-1", "stopped"); err != nil || seq != want {
				t.Errorf("seq = %d, %v, want %d", seq, err, want)
			}
			if turnID, err := s.UnfinishedTurn(t.Context(), "session-1"); err != nil || turnID != tt.unfinished {
				t.Errorf("unfinished = %q, %v", turnID, err)
			}
		})
	}
}

func TestOnlyTheLatestTurnDecidesWhoStartedIt(t *testing.T) {
	s := open(t, nil)
	expect := func(want bool) {
		t.Helper()
		if spawned, err := s.LatestTurnSpawned(t.Context(), "session-1"); err != nil || spawned != want {
			t.Errorf("spawned = %t, %v", spawned, err)
		}
	}
	expect(false)
	record(t, s, NewEvent{TurnID: "a", Kind: TurnStarted, Payload: map[string]string{"spawnedBy": "caller"}}, NewEvent{SessionID: "other", TurnID: "b", Kind: TurnStarted})
	expect(true)
	record(t, s, NewEvent{TurnID: "a", Kind: TurnSuspended}, NewEvent{TurnID: "a", Kind: TurnResumed}, NewEvent{TurnID: "a", Kind: TurnCompleted})
	expect(true)
	record(t, s, NewEvent{TurnID: "c", Kind: TurnStarted, Payload: map[string]string{"requestId": "human"}})
	expect(false)
}
