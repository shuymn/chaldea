package store

import (
	"context"
	"encoding/json"
	"fmt"
)

type Kind string

const (
	SessionCreated      Kind = "session/created"
	SessionUpdated      Kind = "session/updated"
	TurnStarted         Kind = "acp/turn.started"
	UserMessage         Kind = "acp/user.message"
	AgentMessage        Kind = "acp/agent.message"
	AgentThought        Kind = "acp/agent.thought"
	AgentMessageChunk   Kind = "acp/agent.message.chunk"
	AgentThoughtChunk   Kind = "acp/agent.thought.chunk"
	ToolCall            Kind = "acp/tool.call"
	ToolUpdate          Kind = "acp/tool.update"
	PlanUpdated         Kind = "acp/plan.updated"
	CompactionUpdated   Kind = "acp/compaction.updated"
	NoticeReceived      Kind = "acp/notice"
	PermissionRequested Kind = "acp/permission.requested"
	PermissionResolved  Kind = "acp/permission.resolved"
	ConfigUpdated       Kind = "acp/config.updated"
	UsageUpdated        Kind = "acp/usage.updated"
	TurnCompleted       Kind = "acp/turn.completed"
	TurnFailed          Kind = "acp/turn.failed"
	TurnSuspended       Kind = "acp/turn.suspended"
	TurnResumed         Kind = "acp/turn.resumed"
	HandoffRecorded     Kind = "acp/handoff"
	QuestionRequested   Kind = "acp/question.requested"
	QuestionResolved    Kind = "acp/question.resolved"
	QueueUpdated        Kind = "session/queue.updated"
	ArtifactRegistered  Kind = "artifact/registered"
	TerminalCreated     Kind = "terminal/created"
	TerminalUpdated     Kind = "terminal/updated"
	TerminalClosed      Kind = "terminal/closed"
	HostUpdated         Kind = "host/updated"
	HostRemoved         Kind = "host/removed"
	DraftUpdated        Kind = "draft/updated"
	PreferencesUpdated  Kind = "ui/preferences.updated"
	TargetUpdated       Kind = "target/updated"
	PairingUpdated      Kind = "pairing/updated"
)

func (k Kind) InHandoff() bool {
	switch k {
	case UserMessage, AgentMessage, AgentMessageChunk, ToolCall, HandoffRecorded, ArtifactRegistered:
		return true
	default:
		return false
	}
}

type Event struct {
	Seq        int64           `json:"seq"`
	SessionID  string          `json:"sessionId"`
	TurnID     string          `json:"turnId"`
	Kind       Kind            `json:"kind"`
	InHandoff  bool            `json:"inHandoff"`
	SearchText string          `json:"-"`
	Payload    json.RawMessage `json:"payload"`
	CreatedAt  string          `json:"createdAt"`
}

type NewEvent struct {
	SessionID  string
	TurnID     string
	Kind       Kind
	SearchText string
	Payload    any
	Outcome    bool
}

func (t *Tx) Append(event NewEvent) error {
	payload, err := json.Marshal(event.Payload)
	if err != nil {
		return fmt.Errorf("encode %s: %w", event.Kind, err)
	}
	stored := Event{
		SessionID:  event.SessionID,
		TurnID:     event.TurnID,
		Kind:       event.Kind,
		InHandoff:  event.Kind.InHandoff() || event.Outcome,
		SearchText: event.SearchText,
		Payload:    payload,
		CreatedAt:  t.now,
	}
	err = t.tx.QueryRowContext(t.ctx, `
		INSERT INTO events (session_id, turn_id, kind, in_handoff, search_text, payload_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
		stored.SessionID, stored.TurnID, stored.Kind, stored.InHandoff, stored.SearchText, string(payload), stored.CreatedAt,
	).Scan(&stored.Seq)
	if err != nil {
		return err
	}
	t.events = append(t.events, stored)
	return nil
}

func (t *Tx) LastAppendedSeq() int64 {
	if len(t.events) == 0 {
		return 0
	}
	return t.events[len(t.events)-1].Seq
}

func (s *Store) LastMessage(ctx context.Context, sessionID, turnID string) (string, error) {
	var text string
	err := s.reader.QueryRowContext(ctx, `
		SELECT coalesce((SELECT payload_json ->> '$.content.text' FROM events
			WHERE session_id = ? AND turn_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1), '')`,
		sessionID, turnID, AgentMessage).Scan(&text)
	return text, err
}

func (t *Tx) LatestTurn(sessionID string) (string, error) {
	return latestTurn(t.ctx, t.tx, sessionID)
}

func latestTurn(ctx context.Context, db querier, sessionID string) (string, error) {
	var turnID string
	err := db.QueryRowContext(ctx,
		`SELECT coalesce((SELECT turn_id FROM events WHERE session_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1), '')`,
		sessionID, TurnStarted).Scan(&turnID)
	return turnID, err
}

func (s *Store) LatestTurnSpawned(ctx context.Context, sessionID string) (bool, error) {
	var spawned bool
	err := s.reader.QueryRowContext(ctx, `
		SELECT coalesce((SELECT payload_json ->> '$.spawnedBy' FROM events
			WHERE session_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1), '') <> ''`,
		sessionID, TurnStarted).Scan(&spawned)
	return spawned, err
}

func (t *Tx) UnfinishedTurn(sessionID string) (string, error) {
	return unfinishedTurn(t.ctx, t.tx, sessionID)
}

func (s *Store) UnfinishedTurn(ctx context.Context, sessionID string) (string, error) {
	return unfinishedTurn(ctx, s.reader, sessionID)
}

func unfinishedTurn(ctx context.Context, db querier, sessionID string) (string, error) {
	turnID, err := latestTurn(ctx, db, sessionID)
	if err != nil {
		return "", err
	}
	var finished bool
	err = db.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM events WHERE session_id = ? AND turn_id = ? AND kind IN (?, ?))`,
		sessionID, turnID, TurnCompleted, TurnFailed).Scan(&finished)
	if finished {
		turnID = ""
	}
	return turnID, err
}

func (s *Store) StoppedTurnSeq(ctx context.Context, sessionID, reason string) (int64, error) {
	var seq int64
	err := s.reader.QueryRowContext(ctx, `
		SELECT coalesce((SELECT seq FROM events
			WHERE session_id = ?1 AND kind = ?3 AND payload_json ->> '$.error' = ?4
				AND turn_id = (SELECT turn_id FROM events WHERE session_id = ?1 AND kind = ?2 ORDER BY seq DESC LIMIT 1)
			ORDER BY seq DESC LIMIT 1), 0)`,
		sessionID, TurnStarted, TurnFailed, reason).Scan(&seq)
	return seq, err
}

type SuspendedTurn struct {
	Delivered   bool    `json:"delivered"`
	SinceSeq    int64   `json:"sinceSeq,omitempty"`
	Undelivered *Prompt `json:"undelivered,omitempty"`
}

type InterruptedTurn struct {
	StartSeq  int64
	StartedAt string
	Suspended SuspendedTurn
	Prompt    Prompt
	Tools     []json.RawMessage
}

func (t *Tx) InterruptedTurn(sessionID, turnID string) (turn InterruptedTurn, resumable bool, err error) {
	events, err := listEvents(t.ctx, t.tx, `SELECT `+eventColumns+` FROM events
		WHERE session_id = ? AND turn_id = ? AND kind IN (?, ?, ?, ?, ?, ?) ORDER BY seq`,
		sessionID, turnID, TurnStarted, UserMessage, ToolCall, ToolUpdate, TurnSuspended, TurnResumed)
	if err != nil {
		return InterruptedTurn{}, false, err
	}
	for _, event := range events {
		switch event.Kind {
		case TurnStarted:
			turn.StartSeq, turn.StartedAt = event.Seq, event.CreatedAt
		case UserMessage:
			var prompt Prompt
			if err := json.Unmarshal(event.Payload, &prompt); err != nil {
				return InterruptedTurn{}, false, fmt.Errorf("decode event %d: %w", event.Seq, err)
			}
			turn.Prompt = turn.Prompt.Then(prompt)
		case ToolCall, ToolUpdate:
			turn.Tools = append(turn.Tools, event.Payload)
		case TurnSuspended:
			if err := json.Unmarshal(event.Payload, &turn.Suspended); err != nil {
				return InterruptedTurn{}, false, fmt.Errorf("decode event %d: %w", event.Seq, err)
			}
			resumable = true
		case TurnResumed:
			turn.Suspended, resumable = SuspendedTurn{}, false
		}
	}
	if !resumable {
		return InterruptedTurn{}, false, nil
	}
	return turn, true, nil
}

func (t *Tx) HasTurn(sessionID, turnID string) (bool, error) {
	var exists bool
	err := t.tx.QueryRowContext(t.ctx,
		`SELECT EXISTS (SELECT 1 FROM events WHERE session_id = ? AND turn_id = ? AND kind = ?)`,
		sessionID, turnID, TurnStarted).Scan(&exists)
	return exists, err
}

type UnresolvedRequest struct {
	ID         string
	TurnID     string
	IsQuestion bool
}

func (t *Tx) UnresolvedRequests(sessionID string) ([]UnresolvedRequest, error) {
	rows, err := t.tx.QueryContext(t.ctx, `
		SELECT coalesce(payload_json ->> '$.permissionId', payload_json ->> '$.questionId') AS id, turn_id, kind = ?3 FROM events
		WHERE session_id = ?1 AND kind IN (?2, ?3) AND id NOT IN (
			SELECT coalesce(payload_json ->> '$.permissionId', payload_json ->> '$.questionId') FROM events
			WHERE session_id = ?1 AND kind IN (?4, ?5)
		) ORDER BY seq`, sessionID, PermissionRequested, QuestionRequested, PermissionResolved, QuestionResolved)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var unresolved []UnresolvedRequest
	for rows.Next() {
		var r UnresolvedRequest
		if err := rows.Scan(&r.ID, &r.TurnID, &r.IsQuestion); err != nil {
			return nil, err
		}
		unresolved = append(unresolved, r)
	}
	return unresolved, rows.Err()
}

const eventColumns = `seq, session_id, turn_id, kind, in_handoff, search_text, payload_json, created_at`

func (s *Store) EventsAfter(ctx context.Context, seq int64, limit int) ([]Event, error) {
	return listEvents(ctx, s.reader, `SELECT `+eventColumns+` FROM events WHERE seq > ? ORDER BY seq LIMIT ?`, seq, limit)
}

func listEvents(ctx context.Context, db querier, query string, args ...any) ([]Event, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var events []Event
	for rows.Next() {
		var event Event
		var payload string
		if err := rows.Scan(&event.Seq, &event.SessionID, &event.TurnID, &event.Kind, &event.InHandoff,
			&event.SearchText, &payload, &event.CreatedAt); err != nil {
			return nil, err
		}
		event.Payload = json.RawMessage(payload)
		events = append(events, event)
	}
	return events, rows.Err()
}
