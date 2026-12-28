package acp

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"

	"github.com/shuymn/chaldea/internal/store"
)

const maxSubagentDepth = 3

var ErrTurnStopped = errors.New("the calling turn was stopped")

type SpawnRequest struct {
	Prompt string
	Target string
	Model  string
	Effort string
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
		return Subagent{}, causeOf(ctx, err)
	}
	prompt := store.TextPrompt(request.Prompt)
	if err := prompt.Validate(); err != nil {
		return Subagent{}, fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	depth, err := m.subagentDepth(ctx, parent)
	if err != nil {
		return Subagent{}, causeOf(ctx, err)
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
	if err := m.requireEnabledTarget(child); err != nil {
		return Subagent{}, err
	}
	if err := m.configureChild(ctx, parent, &child, request); err != nil {
		return Subagent{}, causeOf(ctx, err)
	}
	if ctx.Err() != nil {
		return Subagent{}, context.Cause(ctx)
	}
	if err := m.Create(context.WithoutCancel(ctx), rand.Text(), child); err != nil {
		return Subagent{}, err
	}
	c := m.conversation(id)
	t, err := c.prompt(context.WithoutCancel(ctx), rand.Text(), prompt)
	if err != nil {
		return Subagent{}, err
	}
	stopped := func() error {
		waiting := fmt.Errorf("stopped waiting for subagent session %s: %w", id, context.Cause(ctx))
		return errors.Join(waiting, m.stopWithCaller(ctx, id))
	}
	if errors.Is(context.Cause(ctx), ErrTurnStopped) {
		return Subagent{}, stopped()
	}
	if !request.Wait || t == nil {
		return Subagent{SessionID: id, Status: store.StatusWorking}, nil
	}
	select {
	case <-t.done:
		if ctx.Err() != nil {
			return Subagent{}, stopped()
		}
	case <-ctx.Done():
		return Subagent{}, stopped()
	case <-m.ctx.Done():
		return Subagent{}, context.Cause(m.ctx)
	}
	return c.outcome(context.WithoutCancel(ctx), t)
}

func (m *Manager) requireEnabledTarget(session NewSession) error {
	if enabled := m.EnabledTargets(session.Host); !slices.Contains(enabled, session.Target) {
		return fmt.Errorf("%w: target %q is not enabled on this host; enabled targets: %s", ErrInvalid, session.Target, strings.Join(enabled, ", "))
	}
	return nil
}

func causeOf(ctx context.Context, err error) error {
	if ctx.Err() != nil && errors.Is(err, ctx.Err()) {
		return context.Cause(ctx)
	}
	return err
}

func (m *Manager) configureChild(ctx context.Context, parent store.Session, child *NewSession, request SpawnRequest) error {
	var cfg SessionConfig
	if err := json.Unmarshal(parent.Config, &cfg); err != nil {
		return err
	}
	if child.Target == parent.Target {
		child.ConfigOptions, child.ModeID = cfg.inherited()
		if cfg.collaboratesInPlan() {
			if err := m.confine(ctx, &cfg, child, true); err != nil {
				return err
			}
		}
	} else {
		if err := m.ApplyHostDefaults(ctx, child); err != nil {
			return err
		}
		if err := m.confine(ctx, &cfg, child, true); err != nil {
			return err
		}
	}
	return m.chooseModelAndEffort(ctx, child, request.Model, request.Effort)
}

func (m *Manager) chooseModelAndEffort(ctx context.Context, child *NewSession, model, effort string) error {
	if model = strings.TrimSpace(model); model != "" {
		offered, err := m.Probe(ctx, child.Host, child.Target, nil)
		if err != nil {
			return err
		}
		for _, option := range offered.options() {
			if option.isEffort() {
				delete(child.ConfigOptions, option.ID)
			}
		}
		if err := child.selectOffered(offered, "model", model, configOption.isModel, mentions); err != nil {
			return err
		}
	}
	if effort = strings.TrimSpace(effort); effort == "" {
		return nil
	}
	offered, err := m.Probe(ctx, child.Host, child.Target, child.ConfigOptions)
	if err != nil {
		return err
	}
	return child.selectOffered(offered, "effort", effort, configOption.isEffort)
}

func (s *NewSession) selectOffered(offered TargetInfo, setting, wanted string, is func(configOption) bool, looser ...func(choice, string) bool) error {
	options := offered.options()
	index := slices.IndexFunc(options, is)
	if index < 0 {
		return fmt.Errorf("%w: %s offers no %s to choose", ErrInvalid, s.Target, setting)
	}
	value, err := chosenFrom(options[index].choices(), setting, wanted, append([]func(choice, string) bool{hasValue, isNamed}, looser...)...)
	if err != nil {
		return err
	}
	return s.selectOption(options[index].ID, value)
}

func chosenFrom(choices []choice, setting, wanted string, matchers ...func(choice, string) bool) (string, error) {
	for _, matches := range matchers {
		matching := slices.DeleteFunc(slices.Clone(choices), func(c choice) bool { return !matches(c, wanted) })
		switch len(matching) {
		case 0:
			continue
		case 1:
			return *matching[0].Value, nil
		default:
			return "", fmt.Errorf("%w: %s %q matches several choices: %s", ErrInvalid, setting, wanted, listed(matching))
		}
	}
	return "", fmt.Errorf("%w: %s %q is not offered; available: %s", ErrInvalid, setting, wanted, listed(choices))
}

func hasValue(c choice, wanted string) bool { return *c.Value == wanted }

func isNamed(c choice, wanted string) bool {
	return strings.EqualFold(*c.Value, wanted) || strings.EqualFold(c.Name, wanted)
}

func mentions(c choice, wanted string) bool {
	value, name := strings.ToLower(*c.Value), strings.ToLower(c.Name)
	return !slices.ContainsFunc(strings.Fields(strings.ToLower(wanted)), func(word string) bool {
		return !strings.Contains(value, word) && !strings.Contains(name, word)
	})
}

func listed(choices []choice) string {
	names := make([]string, len(choices))
	for i, c := range choices {
		names[i] = c.String()
	}
	return strings.Join(names, ", ")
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
	for _, subagent := range subagentsByParent(sessions).descendants(parentID) {
		if !m.busy(subagent.ID) {
			continue
		}
		if err := m.Cancel(m.ctx, rand.Text(), subagent.ID); err != nil && m.ctx.Err() == nil {
			slog.Error("a subagent could not be stopped", "session", subagent.ID, "error", err)
		}
	}
}

type subagentTree map[string][]store.Session

func subagentsByParent(sessions []store.Session) subagentTree {
	tree := subagentTree{}
	for _, session := range sessions {
		if session.Kind == store.KindSubagent && !session.ReadOnly {
			tree[session.ParentID] = append(tree[session.ParentID], session)
		}
	}
	return tree
}

func (tree subagentTree) descendants(parentID string) []store.Session {
	var found []store.Session
	visited := map[string]bool{parentID: true}
	for pending := slices.Clone(tree[parentID]); len(pending) > 0; pending = pending[1:] {
		session := pending[0]
		if visited[session.ID] {
			continue
		}
		visited[session.ID] = true
		found = append(found, session)
		pending = append(pending, tree[session.ID]...)
	}
	return found
}

func (m *Manager) busy(sessionID string) bool {
	c := m.conversationIfExists(sessionID)
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.turn != nil && (!c.turn.cancelled || c.turn.superseded) || len(c.requests) > 0
}
