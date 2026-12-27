package acp

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/shuymn/chaldea/internal/store"
)

type LiveFrame struct {
	Type      string          `json:"type"`
	SessionID string          `json:"sessionId"`
	TurnID    string          `json:"turnId"`
	Kind      store.Kind      `json:"kind"`
	Offset    int             `json:"offset"`
	Payload   json.RawMessage `json:"payload"`
	CreatedAt string          `json:"createdAt"`
}

type liveText struct {
	text  strings.Builder
	units int
}

func (t *liveText) append(text string) (offset int) {
	offset = t.units
	t.text.WriteString(text)
	for _, r := range text {
		t.units += utf16.RuneLen(r)
	}
	return offset
}

type liveSegment struct {
	liveText
	id        string
	kind      store.Kind
	messageID string
	startedAt string
}

func (s *liveSegment) payload(text string) store.TextPayload {
	return store.TextPayload{
		SegmentID: s.id, MessageID: s.messageID, StartedAt: s.startedAt,
		Content: store.TextContent{Type: "text", Text: text},
	}
}

func (s *liveSegment) chunkKind() store.Kind {
	if s.kind == store.AgentThought {
		return store.AgentThoughtChunk
	}
	return store.AgentMessageChunk
}

func (s *liveSegment) endsInsideCode() bool {
	if s == nil || s.kind != store.AgentMessage || s.messageID != "" {
		return false
	}
	fence := ""
	for line := range strings.Lines(s.text.String()) {
		content := strings.TrimLeft(line, " ")
		if len(line)-len(content) > 3 || content == "" {
			continue
		}
		run := content[:len(content)-len(strings.TrimLeft(content, content[:1]))]
		rest := strings.TrimSpace(content[len(run):])
		switch {
		case len(run) < 3 || run[0] != '`' && run[0] != '~':
		case fence == "":
			if run[0] == '~' || !strings.Contains(rest, "`") {
				fence = run
			}
		case run[0] == fence[0] && len(run) >= len(fence) && rest == "":
			fence = ""
		}
	}
	return fence != ""
}

type liveTerminal struct {
	liveText
	unsaved bool
}

type liveBuffer struct {
	open      *liveSegment
	terminals map[string]*liveTerminal
}

func (b *liveBuffer) terminal(toolCallID string) *liveTerminal {
	t, ok := b.terminals[toolCallID]
	if !ok {
		t = &liveTerminal{}
		if b.terminals == nil {
			b.terminals = map[string]*liveTerminal{}
		}
		b.terminals[toolCallID] = t
	}
	return t
}

func (b *liveBuffer) unsavedTerminals() []string {
	var ids []string
	for _, id := range slices.Sorted(maps.Keys(b.terminals)) {
		if b.terminals[id].unsaved {
			ids = append(ids, id)
		}
	}
	return ids
}

func terminalPayload(toolCallID, field, text string) map[string]any {
	return map[string]any{
		"sessionUpdate": "tool_call_update", "toolCallId": toolCallID,
		"_meta": map[string]any{field: map[string]string{"data": text}},
	}
}

func (b *liveBuffer) text(sessionID, turnID string) []store.NewEvent {
	if b.open == nil {
		return nil
	}
	text := b.open.text.String()
	event := store.NewEvent{SessionID: sessionID, TurnID: turnID, Kind: b.open.kind, Payload: b.open.payload(text)}
	if b.open.kind == store.AgentMessage {
		event.SearchText = text
	}
	return []store.NewEvent{event}
}

func (b *liveBuffer) all(sessionID, turnID string) []store.NewEvent {
	events := b.text(sessionID, turnID)
	for _, id := range b.unsavedTerminals() {
		events = append(events, store.NewEvent{
			SessionID: sessionID, TurnID: turnID, Kind: store.ToolUpdate,
			Payload: terminalPayload(id, "terminal_output", b.terminals[id].text.String()),
		})
	}
	return events
}

func (b *liveBuffer) saved() {
	b.open = nil
	for _, t := range b.terminals {
		t.unsaved = false
	}
}

func appendAll(tx *store.Tx, events []store.NewEvent) error {
	for _, event := range events {
		if err := tx.Append(event); err != nil {
			return err
		}
	}
	return nil
}

func (c *conversation) publishLive(kind store.Kind, offset int, payload any) error {
	if c.manager.PublishLive == nil {
		return nil
	}
	frame, err := c.liveFrame(kind, offset, payload)
	if err != nil {
		return err
	}
	c.manager.PublishLive(frame)
	return nil
}

func (c *conversation) liveFrame(kind store.Kind, offset int, payload any) (LiveFrame, error) {
	encoded, err := json.Marshal(payload)
	return LiveFrame{
		Type: "live", SessionID: c.id, TurnID: c.turnID(), Kind: kind, Offset: offset, Payload: encoded, CreatedAt: store.Now(),
	}, err
}

func (c *conversation) liveSnapshot() ([]LiveFrame, error) {
	frames := []LiveFrame{}
	var failure error
	add := func(kind store.Kind, payload any) {
		frame, err := c.liveFrame(kind, 0, payload)
		failure = errors.Join(failure, err)
		frames = append(frames, frame)
	}
	if open := c.live.open; open != nil {
		add(open.chunkKind(), open.payload(open.text.String()))
	}
	for _, id := range c.live.unsavedTerminals() {
		add(store.ToolUpdate, terminalPayload(id, "terminal_output_delta", c.live.terminals[id].text.String()))
	}
	return frames, failure
}

func (c *conversation) deliverLive(deliver func(LiveFrame)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	frames, err := c.liveSnapshot()
	if err != nil {
		slog.Error("streamed output could not be encoded", "session", c.id, "error", err)
	}
	for _, frame := range frames {
		deliver(frame)
	}
}

func (c *conversation) flushDetached() error {
	if c.turn != nil {
		return nil
	}
	if err := c.commitAll(); err != nil {
		return err
	}
	c.live = liveBuffer{}
	return nil
}

func (c *conversation) abandon() {
	if err := c.flushDetached(); err != nil {
		slog.Error("streamed output could not be recorded", "session", c.id, "error", err)
	}
}

func (c *conversation) stream(kind store.Kind, messageID, text string) error {
	open := c.live.open
	if text == "" {
		return nil
	}
	if kind == store.AgentThought && (open == nil || open.kind != kind) && strings.TrimSpace(text) == "" {
		return nil
	}
	if open != nil && (open.kind != kind || kind == store.AgentMessage && messageID != "" && open.messageID != "" && open.messageID != messageID) {
		if err := c.commitText(); err != nil {
			return err
		}
		open = nil
	}
	if open == nil {
		open = &liveSegment{id: rand.Text(), kind: kind, messageID: messageID, startedAt: store.Now()}
		c.live.open = open
	}
	if kind == store.AgentThought && messageID != open.messageID {
		text = "\n\n" + text
	}
	if messageID != "" || kind == store.AgentThought {
		open.messageID = messageID
	}
	offset := open.append(text)
	return c.publishLive(open.chunkKind(), offset, open.payload(text))
}

func (c *conversation) commit(events ...store.NewEvent) error {
	if len(events) == 0 {
		return nil
	}
	return c.manager.Store.Update(context.Background(), func(tx *store.Tx) error { return appendAll(tx, events) })
}

func (c *conversation) commitAll(events ...store.NewEvent) error {
	err := c.commit(append(c.live.all(c.id, c.turnID()), events...)...)
	if err == nil {
		c.live.saved()
	}
	return err
}

func (c *conversation) commitText(events ...store.NewEvent) error {
	err := c.commit(append(c.live.text(c.id, c.turnID()), events...)...)
	if err == nil {
		c.live.open = nil
	}
	return err
}
