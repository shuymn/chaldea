package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

type QueueItem struct {
	ID        string `json:"id"`
	SessionID string `json:"sessionId"`
	Position  int    `json:"position"`
	Prompt    Prompt `json:"prompt"`
	CreatedAt string `json:"createdAt"`
}

const queueColumns = `id, session_id, position, parts_json, created_at`

func (t *Tx) Queue(sessionID string) ([]QueueItem, error) {
	return scanQueue(t.ctx, t.tx, `SELECT `+queueColumns+` FROM queue_items WHERE session_id = ? ORDER BY position`, sessionID)
}

func (t *Tx) ReplaceQueue(sessionID string, items []QueueItem) error {
	return t.writeQueue(sessionID, items, nil)
}

func (t *Tx) ReturnQueue(sessionID string) error {
	items, err := t.Queue(sessionID)
	if err != nil || len(items) == 0 {
		return err
	}
	var returned []Prompt
	var combined Prompt
	for _, item := range items {
		returned = append(returned, item.Prompt)
		combined = combined.Then(item.Prompt)
	}
	key := "session:" + sessionID
	draft, err := t.draftPrompt(key)
	if err != nil {
		return err
	}
	payload, err := json.Marshal(combined.Then(draft))
	if err != nil {
		return err
	}
	if err := t.SaveDraft(key, payload); err != nil {
		return err
	}
	return t.writeQueue(sessionID, nil, returned)
}

func (t *Tx) draftPrompt(key string) (Prompt, error) {
	var raw string
	err := t.tx.QueryRowContext(t.ctx, `SELECT payload_json FROM drafts WHERE key = ?`, key).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return Prompt{}, nil
	}
	return parseDraft([]byte(raw)), err
}

func parseDraft(raw []byte) Prompt {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return TextPrompt(text)
	}
	var segments []json.RawMessage
	if json.Unmarshal(raw, &segments) != nil {
		var prompt Prompt
		if json.Unmarshal(raw, &prompt) != nil {
			return Prompt{}
		}
		return prompt
	}
	var parts []PromptPart
	for _, segment := range segments {
		var part PromptPart
		if json.Unmarshal(segment, &part.Text) == nil || json.Unmarshal(segment, &part) == nil {
			parts = append(parts, part)
		}
	}
	return NewPrompt(parts...)
}

func (t *Tx) writeQueue(sessionID string, items []QueueItem, returned []Prompt) error {
	if _, err := t.tx.ExecContext(t.ctx, `DELETE FROM queue_items WHERE session_id = ?`, sessionID); err != nil {
		return err
	}
	stored := make([]QueueItem, len(items))
	for position, item := range items {
		item.SessionID, item.Position = sessionID, position
		if item.CreatedAt == "" {
			item.CreatedAt = t.now
		}
		parts, err := json.Marshal(item.Prompt.Parts)
		if err != nil {
			return err
		}
		if _, err := t.tx.ExecContext(t.ctx, `INSERT INTO queue_items (`+queueColumns+`) VALUES (?, ?, ?, ?, ?)`,
			item.ID, item.SessionID, item.Position, string(parts), item.CreatedAt); err != nil {
			return err
		}
		stored[position] = item
	}
	return t.Append(NewEvent{SessionID: sessionID, Kind: QueueUpdated, Payload: struct {
		Items    []QueueItem `json:"items"`
		Returned []Prompt    `json:"returned,omitempty"`
	}{stored, returned}})
}

func listQueues(ctx context.Context, db querier) (map[string][]QueueItem, error) {
	items, err := scanQueue(ctx, db, `SELECT `+queueColumns+` FROM queue_items ORDER BY session_id, position`)
	queues := map[string][]QueueItem{}
	for _, item := range items {
		queues[item.SessionID] = append(queues[item.SessionID], item)
	}
	return queues, err
}

func scanQueue(ctx context.Context, db querier, query string, args ...any) ([]QueueItem, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []QueueItem
	for rows.Next() {
		var item QueueItem
		var parts string
		if err := rows.Scan(&item.ID, &item.SessionID, &item.Position, &parts, &item.CreatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(parts), &item.Prompt.Parts); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}
