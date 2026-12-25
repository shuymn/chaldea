package store

import (
	"context"
	"encoding/json"
	"math"
	"strings"
)

const defaultTranscriptTurns = 50

type TranscriptPage struct {
	SessionID  string  `json:"sessionId"`
	Seq        int64   `json:"seq"`
	Events     []Event `json:"events"`
	HasEarlier bool    `json:"hasEarlier"`
	BeforeSeq  int64   `json:"beforeSeq"`
}

type TextContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type TextPayload struct {
	SegmentID string      `json:"segmentId,omitempty"`
	MessageID string      `json:"messageId"`
	StartedAt string      `json:"startedAt,omitempty"`
	Content   TextContent `json:"content"`
}

func (s *Store) SessionTranscript(ctx context.Context, sessionID string, beforeSeq int64, maxTurns int) (TranscriptPage, error) {
	page := TranscriptPage{SessionID: sessionID}
	if maxTurns <= 0 {
		maxTurns = defaultTranscriptTurns
	}
	if beforeSeq <= 0 {
		beforeSeq = math.MaxInt64
	}
	tx, err := s.reader.BeginTx(ctx, nil)
	if err != nil {
		return page, err
	}
	defer tx.Rollback()
	if err := tx.QueryRowContext(ctx, `SELECT coalesce(max(seq), 0) FROM events`).Scan(&page.Seq); err != nil {
		return page, err
	}
	var turns int
	var start int64
	if err := tx.QueryRowContext(ctx, `
		WITH starts AS (
			SELECT min(seq) AS seq FROM events
			WHERE session_id = ?1 AND turn_id <> '' AND seq < ?2
			GROUP BY turn_id ORDER BY 1 DESC LIMIT ?3 + 1
		)
		SELECT count(*), coalesce((SELECT seq FROM starts ORDER BY seq DESC LIMIT 1 OFFSET ?3 - 1), 0) FROM starts`,
		sessionID, beforeSeq, maxTurns).Scan(&turns, &start); err != nil {
		return page, err
	}
	page.HasEarlier = turns > maxTurns
	if !page.HasEarlier {
		start = 0
	}
	events, err := listEvents(ctx, tx, `SELECT `+eventColumns+` FROM events
		WHERE session_id = ? AND seq >= ? AND seq < ? ORDER BY seq`, sessionID, start, beforeSeq)
	if err != nil {
		return page, err
	}
	if len(events) > 0 {
		page.BeforeSeq = events[0].Seq
	}
	page.Events = CoalesceEvents(events)
	return page, nil
}

func CoalesceEvents(events []Event) []Event {
	coalesced := []Event{}
	var run *textRun
	settle := func() {
		if run != nil {
			coalesced = append(coalesced, run.event())
			run = nil
		}
	}
	for _, event := range events {
		switch event.Kind {
		case AgentMessageChunk, AgentThoughtChunk:
			messageID, text, ok := chunkText(event.Payload)
			if !ok || run.join(event, messageID, text) {
				continue
			}
			settle()
			if event.Kind == AgentMessageChunk || strings.TrimSpace(text) != "" {
				run = &textRun{last: event, messageID: messageID, startedAt: event.CreatedAt}
				run.text.WriteString(text)
			}
		case SessionCreated, QueueUpdated:
		case SessionUpdated:
			if resetsContext(event.Payload) {
				settle()
				coalesced = append(coalesced, event)
			}
		default:
			settle()
			coalesced = append(coalesced, event)
		}
	}
	settle()
	return coalesced
}

type textRun struct {
	last      Event
	messageID string
	startedAt string
	text      strings.Builder
}

func (r *textRun) join(chunk Event, messageID, text string) bool {
	if r == nil || r.last.Kind != chunk.Kind || r.last.TurnID != chunk.TurnID {
		return false
	}
	if messageID != r.messageID {
		if chunk.Kind == AgentThoughtChunk {
			r.text.WriteString("\n\n")
			r.messageID = messageID
		} else if messageID != "" && r.messageID != "" {
			return false
		} else if messageID != "" {
			r.messageID = messageID
		}
	}
	r.text.WriteString(text)
	r.last = chunk
	return true
}

func (r *textRun) event() Event {
	event := r.last
	event.Kind = AgentMessage
	if r.last.Kind == AgentThoughtChunk {
		event.Kind = AgentThought
	}
	event.InHandoff = event.Kind.InHandoff()
	event.Payload, _ = json.Marshal(TextPayload{
		MessageID: r.messageID, StartedAt: r.startedAt, Content: TextContent{Type: "text", Text: r.text.String()},
	})
	return event
}

func chunkText(payload json.RawMessage) (messageID, text string, ok bool) {
	var chunk struct {
		MessageID string `json:"messageId"`
		Content   struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	err := json.Unmarshal(payload, &chunk)
	return chunk.MessageID, chunk.Content.Text, err == nil && chunk.Content.Text != ""
}

func resetsContext(payload json.RawMessage) bool {
	var update struct {
		ContextReset bool `json:"contextReset"`
	}
	return json.Unmarshal(payload, &update) == nil && update.ContextReset
}
