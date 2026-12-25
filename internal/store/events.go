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
	NoticeReceived      Kind = "acp/notice"
	PermissionRequested Kind = "acp/permission.requested"
	PermissionResolved  Kind = "acp/permission.resolved"
	ConfigUpdated       Kind = "acp/config.updated"
	UsageUpdated        Kind = "acp/usage.updated"
	TurnCompleted       Kind = "acp/turn.completed"
	TurnFailed          Kind = "acp/turn.failed"
	ArtifactCreated     Kind = "artifact/created"
	DraftUpdated        Kind = "draft/updated"
	PreferencesUpdated  Kind = "ui/preferences.updated"
	TargetUpdated       Kind = "target/updated"
)

func (k Kind) InHandoff() bool {
	switch k {
	case UserMessage, AgentMessage, AgentMessageChunk, ToolCall, ArtifactCreated:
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
		InHandoff:  event.Kind.InHandoff(),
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

func (t *Tx) TurnText(sessionID, turnID string) (string, error) {
	var text string
	err := t.tx.QueryRowContext(t.ctx, `
		SELECT coalesce(group_concat(payload_json ->> '$.content.text', '' ORDER BY seq), '')
		FROM events WHERE session_id = ? AND turn_id = ? AND kind = ?`,
		sessionID, turnID, AgentMessageChunk).Scan(&text)
	return text, err
}

func (t *Tx) LatestTurn(sessionID string) (string, error) {
	var turnID string
	err := t.tx.QueryRowContext(t.ctx,
		`SELECT coalesce((SELECT turn_id FROM events WHERE session_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1), '')`,
		sessionID, TurnStarted).Scan(&turnID)
	return turnID, err
}

type UnresolvedPermission struct {
	ID     string
	TurnID string
}

func (t *Tx) UnresolvedPermissions(sessionID string) ([]UnresolvedPermission, error) {
	rows, err := t.tx.QueryContext(t.ctx, `
		SELECT payload_json ->> '$.permissionId', turn_id FROM events
		WHERE session_id = ?1 AND kind = ?2 AND payload_json ->> '$.permissionId' NOT IN (
			SELECT payload_json ->> '$.permissionId' FROM events WHERE session_id = ?1 AND kind = ?3
		) ORDER BY seq`, sessionID, PermissionRequested, PermissionResolved)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var unresolved []UnresolvedPermission
	for rows.Next() {
		var p UnresolvedPermission
		if err := rows.Scan(&p.ID, &p.TurnID); err != nil {
			return nil, err
		}
		unresolved = append(unresolved, p)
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
