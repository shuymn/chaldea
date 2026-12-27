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
	queueWithoutParts, err := lacksColumn(ctx, tx, "queue_items", "parts_json")
	if err != nil {
		return err
	}
	sessionsWithoutOwnership, err := lacksColumn(ctx, tx, "sessions", "read_only")
	if err != nil {
		return err
	}
	sessionsWithoutHandoffSource, err := lacksColumn(ctx, tx, "sessions", "pending_handoff_session")
	if err != nil {
		return err
	}
	hostsWithoutCommands, err := lacksColumn(ctx, tx, "hosts", "repository_command")
	if err != nil {
		return err
	}
	var statements []string
	if sessionsWithoutHandoff {
		statements = append(statements,
			`ALTER TABLE sessions ADD COLUMN pending_handoff_from TEXT NOT NULL DEFAULT ''`,
			`ALTER TABLE sessions ADD COLUMN pending_handoff_model TEXT NOT NULL DEFAULT ''`)
	}
	if sessionsWithoutOwnership {
		statements = append(statements,
			`ALTER TABLE sessions ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1))`,
			`ALTER TABLE sessions ADD COLUMN can_cancel INTEGER NOT NULL DEFAULT 0 CHECK (can_cancel IN (0, 1))`,
			`ALTER TABLE sessions ADD COLUMN description TEXT NOT NULL DEFAULT ''`,
			`DROP TRIGGER IF EXISTS sessions_cwd_immutable`)
	}
	if sessionsWithoutHandoffSource {
		statements = append(statements, `ALTER TABLE sessions ADD COLUMN pending_handoff_session TEXT NOT NULL DEFAULT ''`)
	}
	if unhostedProjections {
		statements = append(statements,
			`ALTER TABLE target_projections RENAME TO unhosted_target_projections`,
			schema,
			`INSERT INTO target_projections (target, selections_key, projection_json, updated_at)
				SELECT target, selections_key, projection_json, updated_at FROM unhosted_target_projections`,
			`DROP TABLE unhosted_target_projections`)
	}
	if queueWithoutParts {
		statements = append(statements,
			`ALTER TABLE queue_items RENAME TO partless_queue_items`,
			schema,
			`INSERT INTO queue_items (id, session_id, position, parts_json, created_at)
				SELECT id, session_id, position, (
					SELECT json_group_array(json(part)) FROM (
						SELECT json_object('quote', json(value)) AS part FROM json_each(quotes_json)
						UNION ALL
						SELECT json_object('text', text) WHERE text <> ''
					)
				), created_at FROM partless_queue_items`,
			`DROP TABLE partless_queue_items`)
	}
	if hostsWithoutCommands {
		statements = append(statements,
			`ALTER TABLE hosts RENAME TO commandless_hosts`,
			schema,
			`INSERT INTO hosts (id, name, address, scratch_dir, created_at, updated_at)
				SELECT id, name, address, scratch_dir, created_at, updated_at FROM commandless_hosts`,
			`DROP TABLE commandless_hosts`)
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
