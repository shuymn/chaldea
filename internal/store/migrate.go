package store

import (
	"context"
	"database/sql"
)

func initialize(ctx context.Context, writer *sql.DB) error {
	tx, err := writer.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	unhostedProjections, err := lacksColumn(ctx, tx, "target_projections", "host")
	if err != nil {
		return err
	}
	sessionsWithoutHandoff, err := lacksColumn(ctx, tx, "sessions", "pending_handoff_from")
	if err != nil {
		return err
	}
	var statements []string
	if sessionsWithoutHandoff {
		statements = append(statements,
			`ALTER TABLE sessions ADD COLUMN pending_handoff_from TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE sessions ADD COLUMN pending_handoff_model TEXT NOT NULL DEFAULT ''`)
	}
	if unhostedProjections {
		statements = append(statements,
			`ALTER TABLE target_projections RENAME TO unhosted_target_projections`,
			schema,
			`INSERT INTO target_projections (target, selections_key, projection_json, updated_at)
				SELECT target, selections_key, projection_json, updated_at FROM unhosted_target_projections`,
			`DROP TABLE unhosted_target_projections`)
	}
	for _, statement := range append(statements, schema) {
		if _, err := tx.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func lacksColumn(ctx context.Context, tx *sql.Tx, table, column string) (bool, error) {
	var lacks bool
	err := tx.QueryRowContext(ctx, `
		SELECT EXISTS (SELECT 1 FROM pragma_table_info(?1))
			AND NOT EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)`, table, column).Scan(&lacks)
	return lacks, err
}
