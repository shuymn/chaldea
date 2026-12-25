package store

import (
	"context"
	"database/sql"
	"errors"
)

var ErrHostNotFound = errors.New("host not found")

type Host struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Address    string `json:"address"`
	ScratchDir string `json:"scratchDir"`
	Local      bool   `json:"local"`
	CreatedAt  string `json:"createdAt"`
	UpdatedAt  string `json:"updatedAt"`
}

var LocalHost = Host{Name: "Local", Local: true}

const hostColumns = `id, name, address, scratch_dir, created_at, updated_at`

func (t *Tx) SaveHost(host Host) (Host, error) {
	return scanHost(t.tx.QueryRowContext(t.ctx, `
		INSERT INTO hosts (`+hostColumns+`) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET name = excluded.name, address = excluded.address,
			scratch_dir = excluded.scratch_dir, updated_at = excluded.updated_at
		RETURNING `+hostColumns,
		host.ID, host.Name, host.Address, host.ScratchDir, t.now, t.now))
}

func (t *Tx) RemoveHost(id string) error {
	result, err := t.tx.ExecContext(t.ctx, `DELETE FROM hosts WHERE id = ?`, id)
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
	if id == LocalHost.ID {
		return LocalHost, nil
	}
	return scanHost(s.reader.QueryRowContext(ctx, `SELECT `+hostColumns+` FROM hosts WHERE id = ?`, id))
}

func scanHost(row interface{ Scan(...any) error }) (Host, error) {
	var host Host
	err := row.Scan(&host.ID, &host.Name, &host.Address, &host.ScratchDir, &host.CreatedAt, &host.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Host{}, ErrHostNotFound
	}
	return host, err
}

func listHosts(ctx context.Context, db querier) ([]Host, error) {
	rows, err := db.QueryContext(ctx, `SELECT `+hostColumns+` FROM hosts ORDER BY name, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hosts := []Host{LocalHost}
	for rows.Next() {
		host, err := scanHost(rows)
		if err != nil {
			return nil, err
		}
		hosts = append(hosts, host)
	}
	return hosts, rows.Err()
}
