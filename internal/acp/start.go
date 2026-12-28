package acp

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"

	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/store"
)

type StartRequest struct {
	Prompt                string
	Title                 string
	Repository            string
	Worktree              string
	NewWorktree           bool
	AdditionalDirectories []string
	Handoff               bool
	Target                string
	Model                 string
	Effort                string
	Mode                  string
}

func (r StartRequest) staysInWorkspace() bool {
	return r.Repository == "" && r.Worktree == "" && !r.NewWorktree
}

type CreatedSession struct {
	SessionID string       `json:"sessionId"`
	Link      string       `json:"link"`
	Cwd       string       `json:"cwd"`
	Branch    string       `json:"branch,omitempty"`
	Target    string       `json:"target"`
	Status    store.Status `json:"status"`
}

func sessionLink(id string) string { return "chaldea://sessions/" + url.PathEscape(id) }

func (m *Manager) StartSession(ctx context.Context, callerID string, request StartRequest) (CreatedSession, error) {
	caller, err := m.Store.Session(ctx, callerID)
	if err != nil {
		return CreatedSession{}, causeOf(ctx, err)
	}
	if err := m.permitStart(ctx, caller, request); err != nil {
		return CreatedSession{}, causeOf(ctx, err)
	}
	next := NewSession{
		ID: rand.Text(), Kind: store.KindMain, Title: request.Title,
		Host: caller.Host, Target: cmp.Or(request.Target, caller.Target), AdditionalDirectories: request.AdditionalDirectories,
	}
	if request.Handoff {
		next.HandoffFrom = caller.ID
	}
	if err := m.requireEnabledTarget(next); err != nil {
		return CreatedSession{}, err
	}
	if err := m.configureStart(ctx, caller, &next, request); err != nil {
		return CreatedSession{}, causeOf(ctx, err)
	}
	if err := m.Validate(ctx, next); err != nil {
		return CreatedSession{}, causeOf(ctx, err)
	}
	if err := m.locate(ctx, caller, &next, request); err != nil {
		return CreatedSession{}, causeOf(ctx, err)
	}
	if ctx.Err() != nil {
		return CreatedSession{}, context.Cause(ctx)
	}
	ctx = context.WithoutCancel(ctx)
	if err := m.Create(ctx, rand.Text(), next); err != nil {
		return CreatedSession{}, err
	}
	created := CreatedSession{
		SessionID: next.ID, Link: sessionLink(next.ID), Cwd: next.Cwd, Branch: next.Branch, Target: next.Target, Status: store.StatusIdle,
	}
	if request.Prompt == "" {
		return created, nil
	}
	started, err := m.conversation(next.ID).promptFrom(ctx, rand.Text(), store.TextPrompt(request.Prompt), caller.ID)
	if err != nil {
		return CreatedSession{}, fmt.Errorf("session %s was created without its prompt: %w", next.ID, err)
	}
	if started != nil {
		created.Status = store.StatusWorking
	}
	return created, nil
}

func (m *Manager) permitStart(ctx context.Context, caller store.Session, request StartRequest) error {
	if caller.Kind == store.KindSubagent || caller.ReadOnly {
		return fmt.Errorf("%w: a subagent cannot create a main session", ErrInvalid)
	}
	spawned, err := m.Store.LatestTurnSpawned(ctx, caller.ID)
	if err != nil {
		return err
	}
	if spawned {
		return fmt.Errorf("%w: a turn started by an agent cannot create another session", ErrInvalid)
	}
	if request.Prompt != "" && strings.TrimSpace(request.Prompt) == "" {
		return fmt.Errorf("%w: prompt cannot be blank", ErrInvalid)
	}
	return nil
}

func (m *Manager) configureStart(ctx context.Context, caller store.Session, next *NewSession, request StartRequest) error {
	var cfg SessionConfig
	if err := json.Unmarshal(caller.Config, &cfg); err != nil {
		return err
	}
	if cfg.rank() == rankPlan && request.NewWorktree {
		return fmt.Errorf("%w: a session in plan mode cannot create a worktree", ErrInvalid)
	}
	if next.Target == caller.Target {
		next.ConfigOptions, next.ModeID = cfg.inherited()
	} else if err := m.ApplyHostDefaults(ctx, next); err != nil {
		return err
	}
	if err := m.chooseModelAndEffort(ctx, next, request.Model, request.Effort); err != nil {
		return err
	}
	mode := strings.TrimSpace(request.Mode)
	if mode != "" {
		offered, err := m.Probe(ctx, next.Host, next.Target, next.ConfigOptions)
		if err != nil {
			return err
		}
		if err := next.selectMode(offered, mode, cfg.rank()); err != nil {
			return err
		}
	}
	if next.Target != caller.Target || mode != "" || cfg.mode() == "" || cfg.collaboratesInPlan() {
		return m.confine(ctx, &cfg, next, false)
	}
	return nil
}

func (m *Manager) locate(ctx context.Context, caller store.Session, next *NewSession, request StartRequest) error {
	if request.staysInWorkspace() {
		next.Cwd, next.Branch = caller.Cwd, caller.Branch
		if request.AdditionalDirectories == nil {
			next.AdditionalDirectories = caller.AdditionalDirectories
		}
		return nil
	}
	host, err := m.Runner.Host(ctx, caller.Host)
	if err != nil {
		return err
	}
	callerRepository, callerErr := host.MainRepository(ctx, caller.Cwd)
	repository := request.Repository
	if repository == "" {
		if callerErr != nil {
			return fmt.Errorf("%w: this session is not in a git repository; specify repository: %w", ErrInvalid, callerErr)
		}
		repository = callerRepository
	}
	location, err := host.Resolve(ctx, hostrunner.Workspace{Repository: repository, Worktree: request.Worktree, NewWorktree: request.NewWorktree})
	if err != nil {
		return err
	}
	next.Cwd, next.Branch = location.Cwd, location.Branch
	if request.AdditionalDirectories == nil && callerErr == nil && callerRepository == repository {
		next.AdditionalDirectories = slices.DeleteFunc(slices.Clone(caller.AdditionalDirectories), func(directory string) bool { return directory == next.Cwd })
	}
	return nil
}
