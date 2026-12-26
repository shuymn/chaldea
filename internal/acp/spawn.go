package acp

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"

	"github.com/shuymn/chaldea/internal/store"
)

const maxSubagentDepth = 3

var ErrTurnStopped = errors.New("the calling turn was stopped")

type SpawnRequest struct {
	Prompt string
	Target string
	Title  string
	Wait   bool
}

type Subagent struct {
	SessionID string       `json:"sessionId"`
	Status    store.Status `json:"status"`
	Reply     string       `json:"reply,omitempty"`
}

func (m *Manager) Spawn(ctx context.Context, parentID string, request SpawnRequest) (Subagent, error) {
	parent, err := m.Store.Session(ctx, parentID)
	if err != nil {
		return Subagent{}, err
	}
	prompt := store.TextPrompt(request.Prompt)
	if err := prompt.Validate(); err != nil {
		return Subagent{}, fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	depth, err := m.subagentDepth(ctx, parent)
	if err != nil {
		return Subagent{}, err
	}
	if depth >= maxSubagentDepth {
		return Subagent{}, fmt.Errorf("%w: subagents nest at most %d levels deep", ErrInvalid, maxSubagentDepth)
	}
	id := rand.Text()
	child := NewSession{
		ID: id, ParentID: parent.ID, Kind: store.KindSubagent, Title: request.Title,
		Host: parent.Host, Target: cmp.Or(request.Target, parent.Target),
		Cwd: parent.Cwd, Branch: parent.Branch, AdditionalDirectories: parent.AdditionalDirectories,
	}
	if child.Target == parent.Target {
		var cfg SessionConfig
		if err := json.Unmarshal(parent.Config, &cfg); err != nil {
			return Subagent{}, err
		}
		child.ConfigOptions, child.ModeID = cfg.inherited()
	} else if err := m.ApplyHostDefaults(ctx, &child); err != nil {
		return Subagent{}, err
	}
	if err := m.Create(context.WithoutCancel(ctx), rand.Text(), child); err != nil {
		return Subagent{}, err
	}
	c := m.conversation(id)
	t, err := c.prompt(context.WithoutCancel(ctx), rand.Text(), prompt)
	if err != nil {
		return Subagent{}, err
	}
	if err := m.stopWithCaller(ctx, id); err != nil {
		return Subagent{}, err
	}
	if !request.Wait || t == nil {
		return Subagent{SessionID: id, Status: store.StatusWorking}, nil
	}
	select {
	case <-t.done:
	case <-ctx.Done():
		waiting := fmt.Errorf("stopped waiting for subagent session %s: %w", id, context.Cause(ctx))
		return Subagent{}, errors.Join(waiting, m.stopWithCaller(ctx, id))
	case <-m.ctx.Done():
		return Subagent{}, context.Cause(m.ctx)
	}
	return c.outcome(ctx, t)
}

func (c *conversation) outcome(ctx context.Context, t *turn) (Subagent, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	status := store.StatusIdle
	if t.failed {
		status = store.StatusFailed
	}
	reply, err := c.manager.Store.LastMessage(ctx, c.id, t.id)
	return Subagent{SessionID: c.id, Status: status, Reply: reply}, err
}

func (m *Manager) stopWithCaller(ctx context.Context, id string) error {
	if !errors.Is(context.Cause(ctx), ErrTurnStopped) {
		return nil
	}
	return m.Cancel(context.WithoutCancel(ctx), rand.Text(), id)
}

func (m *Manager) subagentDepth(ctx context.Context, session store.Session) (int, error) {
	depth := 0
	visited := map[string]bool{}
	for {
		if visited[session.ID] {
			return 0, fmt.Errorf("%w: session %q is its own ancestor", ErrInvalid, session.ID)
		}
		visited[session.ID] = true
		if session.Kind == store.KindSubagent {
			depth++
		}
		if session.ParentID == "" {
			return depth, nil
		}
		var err error
		if session, err = m.Store.Session(ctx, session.ParentID); err != nil {
			return 0, fmt.Errorf("parent: %w", err)
		}
	}
}

func (m *Manager) cancelSubagents(parentID string) {
	sessions, err := m.Store.Sessions(m.ctx)
	if err != nil {
		if m.ctx.Err() == nil {
			slog.Error("subagents could not be listed", "session", parentID, "error", err)
		}
		return
	}
	children := map[string][]string{}
	for _, session := range sessions {
		if session.Kind == store.KindSubagent && !session.ReadOnly {
			children[session.ParentID] = append(children[session.ParentID], session.ID)
		}
	}
	visited := map[string]bool{parentID: true}
	for pending := children[parentID]; len(pending) > 0; pending = pending[1:] {
		id := pending[0]
		if visited[id] {
			continue
		}
		visited[id] = true
		pending = append(pending, children[id]...)
		if !m.busy(id) {
			continue
		}
		if err := m.Cancel(m.ctx, rand.Text(), id); err != nil && m.ctx.Err() == nil {
			slog.Error("a subagent could not be stopped", "session", id, "error", err)
		}
	}
}

func (m *Manager) busy(sessionID string) bool {
	m.mu.Lock()
	c := m.conversations[sessionID]
	m.mu.Unlock()
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.turn != nil && (!c.turn.cancelled || c.turn.superseded) || len(c.requests) > 0
}
