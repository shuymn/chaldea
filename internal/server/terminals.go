package server

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"

	"github.com/coder/websocket"

	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/pty"
	"github.com/shuymn/chaldea/internal/store"
)

const terminalInputBytes = 1 << 20

var defaultTerminalSize = pty.Size{Cols: 80, Rows: 24}

type Terminals struct {
	*pty.Registry
	store *store.Store

	announcing sync.Mutex
}

func NewTerminals(st *store.Store) *Terminals {
	t := &Terminals{store: st}
	t.Registry = pty.NewRegistry(t.exited)
	return t
}

type terminalPayload struct {
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
	pty.Size
}

func (d *Dispatcher) createTerminal(ctx context.Context, requestID string, p terminalPayload) error {
	t := d.Terminals
	t.announcing.Lock()
	defer t.announcing.Unlock()
	if applied, err := t.store.Applied(ctx, requestID); err != nil || applied {
		return err
	}
	session, err := d.Store.Session(ctx, p.SessionID)
	if err != nil {
		return err
	}
	if session.Lifecycle == store.LifecycleArchived {
		return fmt.Errorf("%w: an archived session has no terminals", ErrInvalidCommand)
	}
	host, err := d.Runner.Host(ctx, session.Host)
	if err != nil {
		return err
	}
	cmd, title := host.Shell(hostrunner.Process{SessionID: session.ID, Cwd: session.Cwd})
	if p.Cols <= 0 || p.Rows <= 0 {
		p.Size = defaultTerminalSize
	}
	info, err := t.Open(cmd, pty.Info{
		SessionID: session.ID, Title: cmp.Or(strings.TrimSpace(p.Title), title), Size: p.Size, CreatedAt: store.Now(),
	})
	if err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidCommand, err)
	}
	if _, err := t.store.Apply(ctx, requestID, func(tx *store.Tx) error {
		return tx.Append(store.NewEvent{Kind: store.TerminalCreated, Payload: map[string]any{"requestId": requestID, "terminal": info}})
	}); err != nil {
		t.Registry.Close(info.ID)
		return err
	}
	return nil
}

func (t *Terminals) exited(info pty.Info) {
	t.announcing.Lock()
	defer t.announcing.Unlock()
	announce := func(tx *store.Tx) error {
		return tx.Append(store.NewEvent{Kind: store.TerminalUpdated, Payload: map[string]any{"terminal": info}})
	}
	if info.ExitCode != nil && *info.ExitCode == 0 {
		closed := t.Registry.Close(info.ID)
		if len(closed) == 0 {
			return
		}
		announce = func(tx *store.Tx) error { return announceClosed(tx, closed) }
	}
	if err := t.store.Update(context.Background(), announce); err != nil {
		slog.Error("terminal exit could not be recorded", "terminal", info.ID, "error", err)
	}
}

func (t *Terminals) Close(ctx context.Context, requestID, id string) error {
	t.announcing.Lock()
	defer t.announcing.Unlock()
	if applied, err := t.store.Applied(ctx, requestID); err != nil || applied {
		return err
	}
	closed := t.Registry.Close(id)
	if len(closed) == 0 {
		return pty.ErrNotFound
	}
	_, err := t.store.Apply(ctx, requestID, func(tx *store.Tx) error { return announceClosed(tx, closed) })
	return err
}

func (t *Terminals) OfSession(sessionID string) []pty.Info {
	infos := []pty.Info{}
	for _, info := range t.List() {
		if info.SessionID == sessionID {
			infos = append(infos, info)
		}
	}
	return infos
}

func (t *Terminals) CloseSession(ctx context.Context, sessionID string) error {
	t.announcing.Lock()
	defer t.announcing.Unlock()
	var ids []string
	for _, info := range t.OfSession(sessionID) {
		ids = append(ids, info.ID)
	}
	closed := t.Registry.Close(ids...)
	if len(closed) == 0 {
		return nil
	}
	return t.store.Update(ctx, func(tx *store.Tx) error { return announceClosed(tx, closed) })
}

func announceClosed(tx *store.Tx, closed []pty.Info) error {
	for _, info := range closed {
		if err := tx.Append(store.NewEvent{Kind: store.TerminalClosed, Payload: map[string]any{
			"terminalId": info.ID, "sessionId": info.SessionID, "exitCode": info.ExitCode,
		}}); err != nil {
			return err
		}
	}
	return nil
}

type TerminalStream struct {
	Terminals *Terminals
}

func (s TerminalStream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	terminal, err := s.Terminals.Get(r.URL.Query().Get("terminal"))
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	socket, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer socket.CloseNow()
	socket.SetReadLimit(terminalInputBytes)
	attachment := terminal.Attach()
	defer attachment.Detach()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go beat(ctx, cancel, socket, 0)
	go func() {
		defer cancel()
		receiveInput(ctx, socket, terminal, attachment)
	}()
	if err := sendOutput(ctx, socket, terminal, attachment); err == nil {
		socket.Close(websocket.StatusNormalClosure, "terminal exited")
	}
}

type terminalControl struct {
	Type     string `json:"type"`
	ExitCode *int   `json:"exitCode,omitempty"`
}

func sendOutput(ctx context.Context, socket *websocket.Conn, terminal *pty.Terminal, attachment *pty.Attachment) error {
	replaying := true
	for {
		if replaying && !attachment.Replaying() {
			replaying = false
			if err := send(ctx, socket, terminalControl{Type: "replayed"}); err != nil {
				return err
			}
		}
		chunk, err := attachment.Next(ctx)
		if errors.Is(err, io.EOF) {
			return send(ctx, socket, terminalControl{Type: "exit", ExitCode: terminal.Info().ExitCode})
		}
		if err != nil {
			return err
		}
		if err := write(ctx, socket, websocket.MessageBinary, chunk); err != nil {
			return err
		}
	}
}

func receiveInput(ctx context.Context, socket *websocket.Conn, terminal *pty.Terminal, attachment *pty.Attachment) {
	for {
		kind, content, err := socket.Read(ctx)
		if err != nil {
			return
		}
		if kind == websocket.MessageBinary {
			if err := terminal.EnqueueInput(content); err != nil {
				slog.Warn("terminal input was dropped", "error", err)
			}
			continue
		}
		var control struct {
			Type string `json:"type"`
			Data string `json:"data"`
			pty.Size
		}
		if json.Unmarshal(content, &control) != nil {
			continue
		}
		switch control.Type {
		case "resize":
			if err := terminal.Resize(control.Size); err != nil {
				slog.Warn("terminal could not be resized", "error", err)
			}
		case "reply":
			if err := attachment.Reply([]byte(control.Data)); err != nil {
				slog.Warn("terminal reply was dropped", "error", err)
			}
		}
	}
}
