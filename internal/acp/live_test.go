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

type toolPayload struct {
	Status string `json:"status"`
	Meta   struct {
		Output struct {
			Data string `json:"data"`
		} `json:"terminal_output"`
		Delta json.RawMessage `json:"terminal_output_delta"`
		Exit  json.RawMessage `json:"terminal_exit"`
	} `json:"_meta"`
}

func (f *fixture) update(updates ...string) {
	f.t.Helper()
	c := f.conversation(f.id)
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, raw := range updates {
		if err := c.link.update(c, json.RawMessage(raw)); err != nil {
			f.t.Fatal(err)
		}
	}
}

func (f *fixture) committed() []store.Event {
	f.t.Helper()
	var events []store.Event
	for {
		select {
		case event := <-f.events:
			events = append(events, event)
		default:
			return events
		}
	}
}

func (f *fixture) frames() []LiveFrame {
	var frames []LiveFrame
	for {
		select {
		case frame := <-f.live:
			frames = append(frames, frame)
		default:
			return frames
		}
	}
}

func textOf(t *testing.T, payload json.RawMessage) store.TextPayload {
	t.Helper()
	var decoded store.TextPayload
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatal(err)
	}
	return decoded
}

func kindsOf(events []store.Event) []store.Kind {
	var kinds []store.Kind
	for _, event := range events {
		kinds = append(kinds, event.Kind)
	}
	return kinds
}

func TestStreamedTurnCommitsOneRowPerSegment(t *testing.T) {
	f := openSession(t, time.Hour)
	f.prompt("prompt", "burst")
	var events []store.Event
	for len(events) == 0 || events[len(events)-1].Kind != store.TurnCompleted {
		events = append(events, <-f.events)
	}
	want := []store.Kind{store.ToolCall, store.AgentMessage, store.ToolUpdate, store.TurnCompleted}
	if got := kindsOf(events); !slices.Equal(got[len(got)-len(want):], want) || count(events)[store.AgentMessage] != 1 || count(events)[store.ToolUpdate] != 1 {
		t.Fatalf("events = %v", got)
	}
	message, tool := events[len(events)-3], events[len(events)-2]

	var streamed strings.Builder
	frames := map[store.Kind]int{}
	for _, frame := range f.frames() {
		frames[frame.Kind]++
		if frame.Kind == store.AgentMessageChunk {
			chunk := textOf(t, frame.Payload)
			if frame.Offset != streamed.Len() || chunk.SegmentID != textOf(t, message.Payload).SegmentID {
				t.Fatalf("frame = %+v %s", frame, frame.Payload)
			}
			streamed.WriteString(chunk.Content.Text)
		}
	}
	if frames[store.AgentMessageChunk] != acptest.BurstChunks || frames[store.ToolUpdate] != acptest.BurstDeltas {
		t.Errorf("frames = %v", frames)
	}
	if full := textOf(t, message.Payload).Content.Text; full != streamed.String() || message.SearchText != full {
		t.Errorf("message = %q, streamed %q", full, streamed.String())
	}
	var settled toolPayload
	decode(t, tool, &settled)
	if strings.Count(settled.Meta.Output.Data, "\n") != acptest.BurstDeltas || settled.Status != "completed" || settled.Meta.Exit == nil {
		t.Errorf("tool = %s", tool.Payload)
	}
	if found, err := f.Store.Search(t.Context(), "d041 word042"); err != nil || !slices.Equal(found, []string{f.id}) {
		t.Errorf("found = %v, %v", found, err)
	}
	var phrase int
	stored, err := f.Store.EventsAfter(t.Context(), 0, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range stored {
		if strings.Contains(event.SearchText, "word041 word042") {
			phrase++
		}
	}
	if phrase != 1 {
		t.Errorf("phrase is indexed %d times", phrase)
	}
}

func TestSegmentsFollowKindsMessagesAndTools(t *testing.T) {
	f := openSession(t, time.Hour)
	f.committed()
	f.update(
		`{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":" \n"}}`,
		`{"sessionUpdate":"agent_thought_chunk","messageId":"r1","content":{"type":"text","text":"𝛼"}}`,
		`{"sessionUpdate":"agent_thought_chunk","messageId":"r2","content":{"type":"text","text":"b"}}`,
		`{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"one"}}`,
		`{"sessionUpdate":"agent_message_chunk","messageId":"m1","content":{"type":"text","text":" more"}}`,
		`{"sessionUpdate":"agent_message_chunk","messageId":"m2","content":{"type":"text","text":"two"}}`,
		`{"sessionUpdate":"tool_call","toolCallId":"a","title":"make"}`,
		`{"sessionUpdate":"agent_message_chunk","messageId":"m2","content":{"type":"text","text":"three"}}`,
		`{"sessionUpdate":"plan","entries":[]}`,
	)
	var got []string
	segments := map[string]bool{}
	for _, event := range f.committed() {
		payload := textOf(t, event.Payload)
		got = append(got, string(event.Kind)+" "+payload.MessageID+" "+payload.Content.Text)
		segments[payload.SegmentID] = true
		if event.Kind == store.AgentThought && event.SearchText != "" {
			t.Errorf("thought is searchable as %q", event.SearchText)
		}
	}
	want := []string{
		"acp/agent.thought r2 𝛼\n\nb", "acp/agent.message m1 one more", "acp/agent.message m2 two",
		"acp/tool.call  ", "acp/agent.message m2 three", "acp/plan.updated  ",
	}
	if !slices.Equal(got, want) || len(segments) != 5 {
		t.Errorf("events = %q in %d segments", got, len(segments))
	}
	if frames := f.frames(); len(frames) != 6 || frames[1].Offset != 2 {
		t.Errorf("frames = %+v", frames)
	}
}

func TestLiveSnapshotHoldsUnsavedOutput(t *testing.T) {
	f := openSession(t, time.Hour)
	f.committed()
	delta := func(data string) string {
		return `{"sessionUpdate":"tool_call_update","toolCallId":"a","_meta":{"terminal_output_delta":{"data":"` + data + `"}}}`
	}
	f.update(
		`{"sessionUpdate":"tool_call","toolCallId":"a","title":"make"}`,
		delta("1"), delta("2"),
		`{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"so "}}`,
		`{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"far"}}`,
	)
	if got := kindsOf(f.committed()); !slices.Equal(got, []store.Kind{store.ToolCall}) {
		t.Errorf("events = %v", got)
	}
	snapshot := f.LiveSnapshot(f.id)
	if len(snapshot) != 2 || snapshot[0].Offset != 0 || textOf(t, snapshot[0].Payload).Content.Text != "so far" || !strings.Contains(string(snapshot[1].Payload), `{"data":"12"}`) {
		t.Fatalf("snapshot = %+v", snapshot)
	}
	transcript, err := f.Transcript(t.Context(), f.id, 0, 0)
	if err != nil || len(transcript.Live) != 2 || transcript.Events[len(transcript.Events)-1].Kind != store.ToolCall {
		t.Errorf("transcript = %+v, %v", transcript, err)
	}

	f.update(`{"sessionUpdate":"tool_call_update","toolCallId":"a","status":"in_progress"}`, delta("3"))
	if snapshot := f.LiveSnapshot(f.id); len(snapshot) != 1 || !strings.Contains(string(snapshot[0].Payload), `{"data":"123"}`) {
		t.Errorf("snapshot = %+v", snapshot)
	}
	f.frames()
	f.prompt("prompt", "hello")
	f.until(store.AgentMessage)
	var outputs []string
	for _, event := range []store.Event{f.until(store.ToolUpdate), f.until(store.ToolUpdate)} {
		var payload toolPayload
		decode(t, event, &payload)
		outputs = append(outputs, payload.Meta.Output.Data)
		if payload.Meta.Delta != nil || event.TurnID != "" {
			t.Errorf("update = %+v %s", event, event.Payload)
		}
	}
	if !slices.Equal(outputs, []string{"12", "123"}) {
		t.Errorf("outputs = %v", outputs)
	}
	if snapshot := f.LiveSnapshot(f.id); len(snapshot) > 1 {
		t.Errorf("saved output is still live: %+v", snapshot)
	}
}
