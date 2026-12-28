package store

import (
	"context"
	"database/sql"
	"errors"
)

func (s *Store) PairedDevice(ctx context.Context) (tokenHash []byte, err error) {
	err = s.reader.QueryRowContext(ctx, `SELECT token_hash FROM paired_device`).Scan(&tokenHash)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return tokenHash, err
}

func (s *Store) PairDevice(ctx context.Context, tokenHash []byte) error {
	return s.Update(ctx, func(tx *Tx) error {
		if _, err := tx.tx.ExecContext(ctx, `
			INSERT INTO paired_device (id, token_hash, created_at) VALUES (1, ?, ?)
			ON CONFLICT (id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at`,
			tokenHash, tx.now); err != nil {
			return err
		}
		return tx.Append(pairingUpdated(true))
	})
}

func (s *Store) UnpairDevice(ctx context.Context, requestID string) (applied bool, err error) {
	return s.Apply(ctx, requestID, func(tx *Tx) error {
		if _, err := tx.tx.ExecContext(ctx, `DELETE FROM paired_device`); err != nil {
			return err
		}
		return tx.Append(pairingUpdated(false))
	})
}

func pairingUpdated(paired bool) NewEvent {
	return NewEvent{Kind: PairingUpdated, Payload: map[string]bool{"paired": paired}}
}
