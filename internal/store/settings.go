package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

type Snapshot struct {
	Seq         int64                      `json:"seq"`
	Hosts       []Host                     `json:"hosts"`
	Sessions    []Session                  `json:"sessions"`
	Queues      map[string][]QueueItem     `json:"queues"`
	Drafts      map[string]json.RawMessage `json:"drafts"`
	Preferences map[string]json.RawMessage `json:"preferences"`
	Artifacts   []Artifact                 `json:"artifacts"`
}

func (t *Tx) SaveDraft(key string, payload json.RawMessage) error {
	_, err := t.tx.ExecContext(t.ctx, `
		INSERT INTO drafts (key, payload_json, updated_at) VALUES (?, ?, ?)
		ON CONFLICT (key) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
		key, string(payload), t.now)
	return err
}

func (t *Tx) DeleteDraft(key string) error {
	_, err := t.tx.ExecContext(t.ctx, `DELETE FROM drafts WHERE key = ?`, key)
	return err
}

func (t *Tx) SavePreference(key string, value json.RawMessage) error {
	_, err := t.tx.ExecContext(t.ctx, `
		INSERT INTO preferences (key, value_json, updated_at) VALUES (?, ?, ?)
		ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
		key, string(value), t.now)
	return err
}

func (t *Tx) DeletePreference(key string) error {
	_, err := t.tx.ExecContext(t.ctx, `DELETE FROM preferences WHERE key = ?`, key)
	return err
}

func (s *Store) Preference(ctx context.Context, key string) (value json.RawMessage, found bool, err error) {
	var raw string
	err = s.reader.QueryRowContext(ctx, `SELECT value_json FROM preferences WHERE key = ?`, key).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	return json.RawMessage(raw), err == nil, err
}

func (s *Store) Snapshot(ctx context.Context) (Snapshot, error) {
	tx, err := s.reader.BeginTx(ctx, nil)
	if err != nil {
		return Snapshot{}, err
	}
	defer tx.Rollback()

	var snapshot Snapshot
	if err := tx.QueryRowContext(ctx, `SELECT coalesce(max(seq), 0) FROM events`).Scan(&snapshot.Seq); err != nil {
		return Snapshot{}, err
	}
	if snapshot.Sessions, err = listSessions(ctx, tx); err != nil {
		return Snapshot{}, err
	}
	if snapshot.Hosts, err = listHosts(ctx, tx); err != nil {
		return Snapshot{}, err
	}
	if snapshot.Queues, err = listQueues(ctx, tx); err != nil {
		return Snapshot{}, err
	}
	if snapshot.Drafts, err = keyedJSON(ctx, tx, `SELECT key, payload_json FROM drafts`); err != nil {
		return Snapshot{}, err
	}
	if snapshot.Preferences, err = keyedJSON(ctx, tx, `SELECT key, value_json FROM preferences`); err != nil {
		return Snapshot{}, err
	}
	if snapshot.Artifacts, err = listArtifacts(ctx, tx, latestArtifacts+` ORDER BY seq`); err != nil {
		return Snapshot{}, err
	}
	return snapshot, nil
}

func keyedJSON(ctx context.Context, db querier, query string) (map[string]json.RawMessage, error) {
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	values := map[string]json.RawMessage{}
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			return nil, err
		}
		values[key] = json.RawMessage(value)
	}
	return values, rows.Err()
}
