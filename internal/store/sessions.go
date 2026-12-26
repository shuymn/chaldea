package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

var ErrSessionNotFound = errors.New("session not found")

type SessionKind string

const (
	KindMain     SessionKind = "main"
	KindSide     SessionKind = "side"
	KindSubagent SessionKind = "subagent"
)

type Status string

const (
	StatusIdle     Status = "idle"
	StatusWorking  Status = "working"
	StatusApproval Status = "approval"
	StatusInput    Status = "input"
	StatusFailed   Status = "failed"
)

type Lifecycle string

const (
	LifecycleActive   Lifecycle = "active"
	LifecycleSettled  Lifecycle = "settled"
	LifecycleArchived Lifecycle = "archived"
)

type Session struct {
	ID                    string          `json:"id"`
	ParentID              string          `json:"parentId"`
	Kind                  SessionKind     `json:"kind"`
	Title                 string          `json:"title"`
	TitleLocked           bool            `json:"titleLocked"`
	Host                  string          `json:"host"`
	Target                string          `json:"target"`
	ACPSessionID          string          `json:"acpSessionId"`
	Cwd                   string          `json:"cwd"`
	AdditionalDirectories []string        `json:"additionalDirectories"`
	Branch                string          `json:"branch"`
	Status                Status          `json:"status"`
	Lifecycle             Lifecycle       `json:"lifecycle"`
	Unread                bool            `json:"unread"`
	Config                json.RawMessage `json:"config"`
	CreatedAt             string          `json:"createdAt"`
	UpdatedAt             string          `json:"updatedAt"`
	PendingHandoffFrom    string          `json:"pendingHandoffFrom"`
	PendingHandoffModel   string          `json:"-"`
	PendingHandoffSession string          `json:"pendingHandoffSession"`
	ReadOnly              bool            `json:"readOnly"`
	CanCancel             bool            `json:"canCancel"`
	Description           string          `json:"description"`
}

const sessionColumns = `id, parent_id, kind, title, title_locked, host, target, acp_session_id, cwd,
	additional_directories, branch, status, lifecycle, unread, config_json, created_at, updated_at,
	pending_handoff_from, pending_handoff_model, read_only, can_cancel, description, pending_handoff_session`

func (t *Tx) CreateSession(session Session) (Session, error) {
	session.CreatedAt, session.UpdatedAt = t.now, t.now
	if session.AdditionalDirectories == nil {
		session.AdditionalDirectories = []string{}
	}
	directories, err := json.Marshal(session.AdditionalDirectories)
	if err != nil {
		return Session{}, err
	}
	_, err = t.tx.ExecContext(t.ctx,
		`INSERT INTO sessions (`+sessionColumns+`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		session.ID, session.ParentID, session.Kind, session.Title, session.TitleLocked, session.Host, session.Target,
		session.ACPSessionID, session.Cwd, string(directories), session.Branch, session.Status, session.Lifecycle,
		session.Unread, string(session.Config), session.CreatedAt, session.UpdatedAt,
		session.PendingHandoffFrom, session.PendingHandoffModel, session.ReadOnly, session.CanCancel, session.Description,
		session.PendingHandoffSession)
	return session, err
}

func (t *Tx) Session(id string) (Session, error) {
	return scanSession(t.tx.QueryRowContext(t.ctx, `SELECT `+sessionColumns+` FROM sessions WHERE id = ?`, id))
}

func (t *Tx) SaveSession(session Session) error {
	_, err := t.tx.ExecContext(t.ctx, `
		UPDATE sessions SET title = ?, title_locked = ?, target = ?, acp_session_id = ?, status = ?, lifecycle = ?,
			unread = ?, config_json = ?, updated_at = ?, pending_handoff_from = ?, pending_handoff_model = ?,
			cwd = ?, can_cancel = ?, description = ?, pending_handoff_session = ? WHERE id = ?`,
		session.Title, session.TitleLocked, session.Target, session.ACPSessionID, session.Status, session.Lifecycle,
		session.Unread, string(session.Config), session.UpdatedAt, session.PendingHandoffFrom, session.PendingHandoffModel,
		session.Cwd, session.CanCancel, session.Description, session.PendingHandoffSession, session.ID)
	return err
}

func (s *Store) Session(ctx context.Context, id string) (Session, error) {
	return scanSession(s.reader.QueryRowContext(ctx, `SELECT `+sessionColumns+` FROM sessions WHERE id = ?`, id))
}

func (s *Store) NativeSubagent(ctx context.Context, parentID, acpSessionID string) (Session, error) {
	return scanSession(s.reader.QueryRowContext(ctx, `SELECT `+sessionColumns+` FROM sessions
		WHERE parent_id = ? AND acp_session_id = ? AND read_only = 1`, parentID, acpSessionID))
}

func (s *Store) Sessions(ctx context.Context) ([]Session, error) {
	return listSessions(ctx, s.reader)
}

type querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func listSessions(ctx context.Context, db querier) ([]Session, error) {
	rows, err := db.QueryContext(ctx, `SELECT `+sessionColumns+` FROM sessions ORDER BY updated_at DESC, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	sessions := []Session{}
	for rows.Next() {
		session, err := scanSession(rows)
		if err != nil {
			return nil, err
		}
		sessions = append(sessions, session)
	}
	return sessions, rows.Err()
}

func scanSession(row interface{ Scan(...any) error }) (Session, error) {
	var session Session
	var directories, config string
	err := row.Scan(&session.ID, &session.ParentID, &session.Kind, &session.Title, &session.TitleLocked, &session.Host,
		&session.Target, &session.ACPSessionID, &session.Cwd, &directories, &session.Branch, &session.Status,
		&session.Lifecycle, &session.Unread, &config, &session.CreatedAt, &session.UpdatedAt,
		&session.PendingHandoffFrom, &session.PendingHandoffModel, &session.ReadOnly, &session.CanCancel, &session.Description,
		&session.PendingHandoffSession)
	if errors.Is(err, sql.ErrNoRows) {
		return Session{}, ErrSessionNotFound
	}
	if err != nil {
		return Session{}, err
	}
	session.Config = json.RawMessage(config)
	return session, json.Unmarshal([]byte(directories), &session.AdditionalDirectories)
}
