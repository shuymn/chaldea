package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

var ErrHostNotFound = errors.New("host not found")

type Host struct {
	ID                string          `json:"id"`
	Name              string          `json:"name"`
	Address           string          `json:"address"`
	ScratchDir        string          `json:"scratchDir"`
	RepositoryCommand []string        `json:"repositoryCommand"`
	WorktreeCommand   []string        `json:"worktreeCommand"`
	DefaultTarget     string          `json:"defaultTarget"`
	DefaultConfig     json.RawMessage `json:"defaultConfig"`
	Local             bool            `json:"local"`
	CreatedAt         string          `json:"createdAt"`
	UpdatedAt         string          `json:"updatedAt"`
}

var LocalHost = Host{
	Name: "Local", Local: true,
	RepositoryCommand: []string{}, WorktreeCommand: []string{}, DefaultConfig: json.RawMessage(`{}`),
}

const hostColumns = `id, name, address, scratch_dir, repository_command, worktree_command, default_target, default_config,
	created_at, updated_at`

func (t *Tx) SaveHost(host Host) (Host, error) {
	repositoryCommand, err := json.Marshal(append([]string{}, host.RepositoryCommand...))
	if err != nil {
		return Host{}, err
	}
	worktreeCommand, err := json.Marshal(append([]string{}, host.WorktreeCommand...))
	if err != nil {
		return Host{}, err
	}
	defaultConfig := "{}"
	if len(host.DefaultConfig) > 0 {
		defaultConfig = string(host.DefaultConfig)
	}
	return scanHost(t.tx.QueryRowContext(t.ctx, `
		INSERT INTO hosts (`+hostColumns+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET name = excluded.name, address = excluded.address,
			scratch_dir = excluded.scratch_dir, repository_command = excluded.repository_command,
			worktree_command = excluded.worktree_command, default_target = excluded.default_target,
			default_config = excluded.default_config, updated_at = excluded.updated_at
		RETURNING `+hostColumns,
		host.ID, host.Name, host.Address, host.ScratchDir, string(repositoryCommand), string(worktreeCommand),
		host.DefaultTarget, defaultConfig, t.now, t.now))
}

func (t *Tx) RemoveHost(id string) error {
	result, err := t.tx.ExecContext(t.ctx, `DELETE FROM hosts WHERE id = ? AND id <> ''`, id)
	if err != nil {
		return err
	}
	removed, err := result.RowsAffected()
	if err == nil && removed == 0 {
		return ErrHostNotFound
	}
	return err
}

func (s *Store) Host(ctx context.Context, id string) (Host, error) {
	return findHost(ctx, s.reader, id)
}

func (t *Tx) Host(id string) (Host, error) { return findHost(t.ctx, t.tx, id) }

func findHost(ctx context.Context, db querier, id string) (Host, error) {
	host, err := scanHost(db.QueryRowContext(ctx, `SELECT `+hostColumns+` FROM hosts WHERE id = ?`, id))
	if errors.Is(err, ErrHostNotFound) && id == LocalHost.ID {
		return LocalHost, nil
	}
	return host, err
}

func scanHost(row interface{ Scan(...any) error }) (Host, error) {
	var host Host
	var repositoryCommand, worktreeCommand, defaultConfig string
	err := row.Scan(&host.ID, &host.Name, &host.Address, &host.ScratchDir, &repositoryCommand, &worktreeCommand,
		&host.DefaultTarget, &defaultConfig, &host.CreatedAt, &host.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Host{}, ErrHostNotFound
	}
	if err != nil {
		return Host{}, err
	}
	host.Local, host.DefaultConfig = host.ID == LocalHost.ID, json.RawMessage(defaultConfig)
	return host, errors.Join(
		json.Unmarshal([]byte(repositoryCommand), &host.RepositoryCommand),
		json.Unmarshal([]byte(worktreeCommand), &host.WorktreeCommand),
	)
}

func listHosts(ctx context.Context, db querier) ([]Host, error) {
	local, err := findHost(ctx, db, LocalHost.ID)
	if err != nil {
		return nil, err
	}
	rows, err := db.QueryContext(ctx, `SELECT `+hostColumns+` FROM hosts WHERE id <> '' ORDER BY name, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hosts := []Host{local}
	for rows.Next() {
		host, err := scanHost(rows)
		if err != nil {
			return nil, err
		}
		hosts = append(hosts, host)
	}
	return hosts, rows.Err()
}
