package acp

import (
	"cmp"
	"context"
	"crypto/rand"
	"fmt"

	"github.com/shuymn/chaldea/internal/store"
)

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
	id := rand.Text()
	if err := m.Create(context.WithoutCancel(ctx), rand.Text(), NewSession{
		ID: id, ParentID: parent.ID, Kind: store.KindSubagent, Title: request.Title,
		Host: parent.Host, Target: cmp.Or(request.Target, parent.Target),
		Cwd: parent.Cwd, Branch: parent.Branch, AdditionalDirectories: parent.AdditionalDirectories,
	}); err != nil {
		return Subagent{}, err
	}
	c := m.conversation(id)
	t, err := c.prompt(context.WithoutCancel(ctx), rand.Text(), prompt)
	if err != nil {
		return Subagent{}, err
	}
	if !request.Wait || t == nil {
		return Subagent{SessionID: id, Status: store.StatusWorking}, nil
	}
	select {
	case <-t.done:
	case <-ctx.Done():
		return Subagent{}, fmt.Errorf("stopped waiting for subagent session %s: %w", id, context.Cause(ctx))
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
