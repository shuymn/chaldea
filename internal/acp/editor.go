package acp

import (
	"encoding/json"
	"fmt"
	"maps"

	"github.com/shuymn/chaldea/internal/store"
)

type editor struct {
	tx        *store.Tx
	session   store.Session
	config    SessionConfig
	announced map[string]any
}

func edit(tx *store.Tx, sessionID string, change func(*editor) error) error {
	session, err := tx.Session(sessionID)
	if err != nil {
		return err
	}
	e := &editor{tx: tx, session: session}
	if err := json.Unmarshal(session.Config, &e.config); err != nil {
		return err
	}
	if err := change(e); err != nil {
		return err
	}
	if e.session.Config, err = json.Marshal(e.config); err != nil {
		return err
	}
	if err := tx.SaveSession(e.session); err != nil {
		return err
	}
	if e.announced == nil {
		return nil
	}
	e.announced["session"] = e.session
	return e.append(store.SessionUpdated, "", "", e.announced)
}

func (e *editor) writable() error {
	if e.session.ReadOnly {
		return fmt.Errorf("%w: the parent agent runs this subagent", ErrInvalid)
	}
	return nil
}

func (e *editor) append(kind store.Kind, turnID, searchText string, payload any) error {
	return e.tx.Append(store.NewEvent{SessionID: e.session.ID, TurnID: turnID, Kind: kind, SearchText: searchText, Payload: payload})
}

func (e *editor) announce(details map[string]any) {
	if e.announced == nil {
		e.announced = map[string]any{}
	}
	maps.Copy(e.announced, details)
}

func (e *editor) touch() { e.session.UpdatedAt = e.tx.Now() }

func (e *editor) configUpdated(failure error) error {
	payload := struct {
		SessionConfig
		Error string `json:"error,omitempty"`
	}{SessionConfig: e.config}
	if failure != nil {
		payload.Error = failure.Error()
	}
	return e.append(store.ConfigUpdated, "", "", payload)
}

func (e *editor) finish(turnID string, kind store.Kind, payload map[string]any) error {
	text, err := e.tx.TurnText(e.session.ID, turnID)
	if err != nil {
		return err
	}
	e.session.Status = store.StatusIdle
	if kind == store.TurnFailed {
		e.session.Status = store.StatusFailed
	}
	e.session.Unread = true
	e.touch()
	return e.append(kind, turnID, text, payload)
}
