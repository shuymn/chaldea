package store

import (
	"context"
	"encoding/json"
)

type TargetProjection struct {
	Target        string
	SelectionsKey string
	Projection    json.RawMessage
}

func (s *Store) TargetProjections(ctx context.Context) ([]TargetProjection, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT target, selections_key, projection_json FROM target_projections ORDER BY target, selections_key`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var projections []TargetProjection
	for rows.Next() {
		var p TargetProjection
		var projection string
		if err := rows.Scan(&p.Target, &p.SelectionsKey, &projection); err != nil {
			return nil, err
		}
		p.Projection = json.RawMessage(projection)
		projections = append(projections, p)
	}
	return projections, rows.Err()
}

func (t *Tx) SaveTargetProjection(p TargetProjection) error {
	_, err := t.tx.ExecContext(t.ctx, `
		INSERT INTO target_projections (target, selections_key, projection_json, updated_at) VALUES (?, ?, ?, ?)
		ON CONFLICT (target, selections_key) DO UPDATE SET
			projection_json = excluded.projection_json, updated_at = excluded.updated_at`,
		p.Target, p.SelectionsKey, string(p.Projection), t.now)
	return err
}

func (t *Tx) ClearTargetProjections(target string) error {
	_, err := t.tx.ExecContext(t.ctx, `DELETE FROM target_projections WHERE target = ?`, target)
	return err
}
