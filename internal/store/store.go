package store

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const (
	fileName       = "chaldea.db"
	timeLayout     = "2006-01-02T15:04:05.000000000Z"
	maxReaderConns = 8
)

//go:embed schema.sql
var schema string

type CommitObserver func([]Event)

type Store struct {
	writer   *sql.DB
	reader   *sql.DB
	observer CommitObserver

	commitMu sync.Mutex
}

func Open(ctx context.Context, dataDir string, observer CommitObserver) (*Store, error) {
	path := filepath.Join(dataDir, fileName)
	writer, err := openPool(path, "_txlock", "immediate")
	if err != nil {
		return nil, err
	}
	writer.SetMaxOpenConns(1)
	if _, err := writer.ExecContext(ctx, schema); err != nil {
		return nil, errors.Join(fmt.Errorf("initialize %s: %w", fileName, err), writer.Close())
	}
	reader, err := openPool(path, "_pragma", "query_only(ON)")
	if err != nil {
		return nil, errors.Join(err, writer.Close())
	}
	reader.SetMaxOpenConns(maxReaderConns)
	return &Store{writer: writer, reader: reader, observer: observer}, nil
}

func openPool(path, key, value string) (*sql.DB, error) {
	query := url.Values{"_pragma": {
		"busy_timeout(5000)",
		"journal_mode(WAL)",
		"synchronous(NORMAL)",
		"foreign_keys(ON)",
	}}
	query.Add(key, value)
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: query.Encode()}
	return sql.Open("sqlite", dsn.String())
}

func (s *Store) Close() error {
	return errors.Join(s.reader.Close(), s.writer.Close())
}

type Tx struct {
	ctx    context.Context
	tx     *sql.Tx
	now    string
	events []Event
}

func Now() string { return time.Now().UTC().Format(timeLayout) }

func (t *Tx) Now() string { return t.now }

func (s *Store) Update(ctx context.Context, change func(*Tx) error) error {
	s.commitMu.Lock()
	defer s.commitMu.Unlock()

	tx, err := s.writer.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	t := &Tx{ctx: ctx, tx: tx, now: Now()}
	if err := change(t); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if s.observer != nil && len(t.events) > 0 {
		s.observer(t.events)
	}
	return nil
}

func (s *Store) Apply(ctx context.Context, requestID string, change func(*Tx) error) (applied bool, err error) {
	err = s.Update(ctx, func(t *Tx) error {
		result, err := t.tx.ExecContext(ctx,
			`INSERT INTO commands (request_id, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING`, requestID, t.now)
		if err != nil {
			return err
		}
		inserted, err := result.RowsAffected()
		if err != nil || inserted == 0 {
			return err
		}
		applied = true
		return change(t)
	})
	return applied && err == nil, err
}

func (s *Store) Applied(ctx context.Context, requestID string) (bool, error) {
	var applied bool
	err := s.reader.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM commands WHERE request_id = ?)`, requestID).Scan(&applied)
	return applied, err
}
