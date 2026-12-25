package store

import (
	"context"
	"encoding/json"
)

type QueueItem struct {
	ID        string `json:"id"`
	SessionID string `json:"sessionId"`
	Position  int    `json:"position"`
	Prompt
	CreatedAt string `json:"createdAt"`
}

const queueColumns = `id, session_id, position, text, quotes_json, created_at`

func (t *Tx) Queue(sessionID string) ([]QueueItem, error) {
	return scanQueue(t.ctx, t.tx, `SELECT `+queueColumns+` FROM queue_items WHERE session_id = ? ORDER BY position`, sessionID)
}

func (t *Tx) ReplaceQueue(sessionID string, items []QueueItem) error {
	if _, err := t.tx.ExecContext(t.ctx, `DELETE FROM queue_items WHERE session_id = ?`, sessionID); err != nil {
		return err
	}
	stored := make([]QueueItem, len(items))
	for position, item := range items {
		item.SessionID, item.Position = sessionID, position
		if item.CreatedAt == "" {
			item.CreatedAt = t.now
		}
		quotes := item.Quotes
		if quotes == nil {
			quotes = []Quote{}
		}
		encoded, err := json.Marshal(quotes)
		if err != nil {
			return err
		}
		if _, err := t.tx.ExecContext(t.ctx, `INSERT INTO queue_items (`+queueColumns+`) VALUES (?, ?, ?, ?, ?, ?)`,
			item.ID, item.SessionID, item.Position, item.Text, string(encoded), item.CreatedAt); err != nil {
			return err
		}
		stored[position] = item
	}
	return t.Append(NewEvent{SessionID: sessionID, Kind: QueueUpdated, Payload: map[string]any{"items": stored}})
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
		var quotes string
		if err := rows.Scan(&item.ID, &item.SessionID, &item.Position, &item.Text, &quotes, &item.CreatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(quotes), &item.Quotes); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}
