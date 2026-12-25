package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	repositoryCommandPreference = "repositoryCommand"
	worktreeCommandPreference   = "worktreeCommand"
)

type Dispatcher struct {
	store   *store.Store
	manager *acp.Manager
	runner  *hostrunner.Local
	hub     *Hub

	creating sync.Mutex

	mu      sync.Mutex
	ctx     context.Context
	cancel  context.CancelFunc
	queries sync.WaitGroup
}

func NewDispatcher(st *store.Store, manager *acp.Manager, runner *hostrunner.Local, hub *Hub) *Dispatcher {
	d := &Dispatcher{store: st, manager: manager, runner: runner, hub: hub}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	return d
}

func (d *Dispatcher) Close() {
	d.mu.Lock()
	d.cancel()
	d.mu.Unlock()
	d.queries.Wait()
}

func (d *Dispatcher) Submit(ctx context.Context, command Command) error {
	err := d.dispatch(context.WithoutCancel(ctx), command)
	for _, invalid := range []error{acp.ErrInvalid, hostrunner.ErrInvalidWorkspace} {
		if errors.Is(err, invalid) {
			return errors.Join(ErrInvalidCommand, err)
		}
	}
	return err
}

func (d *Dispatcher) dispatch(ctx context.Context, command Command) error {
	switch command.Type {
	case "session.create":
		return decoded(command, func(p createPayload) error { return d.create(ctx, command.RequestID, p) })
	case "session.prompt":
		return decoded(command, func(p struct {
			SessionID string `json:"sessionId"`
			Text      string `json:"text"`
		}) error {
			return d.manager.Prompt(ctx, command.RequestID, p.SessionID, p.Text)
		})
	case "session.cancel":
		return decoded(command, func(p sessionPayload) error {
			return d.manager.Cancel(ctx, command.RequestID, p.SessionID)
		})
	case "session.config.set":
		return decoded(command, func(p struct {
			SessionID string          `json:"sessionId"`
			ConfigID  string          `json:"configId"`
			Value     json.RawMessage `json:"value"`
			ModeID    string          `json:"modeId"`
		}) error {
			if (p.ConfigID == "") == (p.ModeID == "") {
				return fmt.Errorf("%w: exactly one of configId and modeId is required", ErrInvalidCommand)
			}
			if p.ModeID != "" {
				return d.manager.SetMode(ctx, command.RequestID, p.SessionID, p.ModeID)
			}
			return d.manager.SetConfigOption(ctx, command.RequestID, p.SessionID, p.ConfigID, p.Value)
		})
	case "session.lifecycle.set":
		return decoded(command, func(p struct {
			SessionID string          `json:"sessionId"`
			Lifecycle store.Lifecycle `json:"lifecycle"`
		}) error {
			return d.manager.SetLifecycle(ctx, command.RequestID, p.SessionID, p.Lifecycle)
		})
	case "session.rename":
		return decoded(command, func(p struct {
			SessionID string `json:"sessionId"`
			Title     string `json:"title"`
		}) error {
			return d.manager.Rename(ctx, command.RequestID, p.SessionID, p.Title)
		})
	case "session.read":
		return decoded(command, func(p sessionPayload) error {
			return d.manager.MarkRead(ctx, command.RequestID, p.SessionID)
		})
	case "session.transcript":
		return decoded(command, func(p struct {
			SessionID string `json:"sessionId"`
			BeforeSeq int64  `json:"beforeSeq"`
			Limit     int    `json:"limit"`
		}) error {
			return d.query(command, localHost.ID, func(ctx context.Context) (any, error) {
				return d.manager.Transcript(ctx, p.SessionID, p.BeforeSeq, p.Limit)
			})
		})
	case "permission.respond":
		return decoded(command, func(p struct {
			SessionID    string `json:"sessionId"`
			PermissionID string `json:"permissionId"`
			OptionID     string `json:"optionId"`
		}) error {
			return d.manager.Respond(ctx, command.RequestID, p.SessionID, p.PermissionID, p.OptionID)
		})
	case "draft.save":
		return decoded(command, func(p draftPayload) error { return d.saveDraft(ctx, command.RequestID, p) })
	case "preferences.save":
		return decoded(command, func(p preferencePayload) error { return d.savePreference(ctx, command.RequestID, p) })
	case "discovery.repos":
		return decoded(command, func(p struct {
			Host string `json:"host"`
		}) error {
			return d.query(command, p.Host, func(ctx context.Context) (any, error) {
				repositories, err := d.runner.Repositories(ctx)
				return map[string]any{"repositories": repositories}, err
			})
		})
	case "discovery.worktrees":
		return decoded(command, func(p struct {
			Host       string `json:"host"`
			Repository string `json:"repository"`
		}) error {
			return d.query(command, p.Host, func(ctx context.Context) (any, error) {
				worktrees, err := d.runner.Worktrees(ctx, p.Repository)
				return map[string]any{"worktrees": worktrees}, err
			})
		})
	case "search.query":
		return decoded(command, func(p struct {
			Query string `json:"query"`
		}) error {
			return d.query(command, localHost.ID, func(ctx context.Context) (any, error) {
				ids, err := d.store.Search(ctx, p.Query)
				return map[string]any{"sessionIds": ids}, err
			})
		})
	case "target.probe":
		return decoded(command, func(p struct {
			Host          string                     `json:"host"`
			Target        string                     `json:"target"`
			ConfigOptions map[string]json.RawMessage `json:"configOptions"`
		}) error {
			return d.query(command, p.Host, func(ctx context.Context) (any, error) {
				return d.manager.Probe(ctx, p.Target, p.ConfigOptions)
			})
		})
	default:
		return fmt.Errorf("%w: unknown type %q", ErrInvalidCommand, command.Type)
	}
}

func decoded[P any](command Command, handle func(P) error) error {
	var payload P
	if len(command.Payload) == 0 {
		return fmt.Errorf("%w: payload is required", ErrInvalidCommand)
	}
	if err := json.Unmarshal(command.Payload, &payload); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidCommand, err)
	}
	return handle(payload)
}

type sessionPayload struct {
	SessionID string `json:"sessionId"`
}

type createPayload struct {
	Host                  string                     `json:"host"`
	Target                string                     `json:"target"`
	Kind                  store.SessionKind          `json:"kind"`
	ParentID              string                     `json:"parentId"`
	Title                 string                     `json:"title"`
	Repository            string                     `json:"repository"`
	Worktree              string                     `json:"worktree"`
	NewWorktree           bool                       `json:"newWorktree"`
	AdditionalDirectories []string                   `json:"additionalDirectories"`
	ConfigOptions         map[string]json.RawMessage `json:"configOptions"`
	ModeID                string                     `json:"modeId"`
}

func (d *Dispatcher) create(ctx context.Context, requestID string, p createPayload) error {
	if err := requireLocal(p.Host); err != nil {
		return err
	}
	d.creating.Lock()
	defer d.creating.Unlock()
	if applied, err := d.store.Applied(ctx, requestID); err != nil || applied {
		return err
	}
	request := acp.NewSession{
		ParentID:              p.ParentID,
		Kind:                  p.Kind,
		Title:                 p.Title,
		Target:                p.Target,
		AdditionalDirectories: p.AdditionalDirectories,
		ConfigOptions:         p.ConfigOptions,
		ModeID:                p.ModeID,
	}
	if request.Kind == "" {
		request.Kind = store.KindMain
	}
	if err := d.manager.Validate(ctx, request); err != nil {
		return err
	}
	location, err := d.runner.Resolve(ctx, hostrunner.Workspace{
		Repository: p.Repository, Worktree: p.Worktree, NewWorktree: p.NewWorktree,
	})
	if err != nil {
		return err
	}
	request.Cwd, request.Branch = location.Cwd, location.Branch
	return d.manager.Create(ctx, requestID, request)
}

func requireLocal(host string) error {
	if host != localHost.ID {
		return fmt.Errorf("%w: unknown host %q", ErrInvalidCommand, host)
	}
	return nil
}

type draftPayload struct {
	Key     string          `json:"key"`
	Payload json.RawMessage `json:"payload"`
}

func (d *Dispatcher) saveDraft(ctx context.Context, requestID string, p draftPayload) error {
	if strings.TrimSpace(p.Key) == "" {
		return fmt.Errorf("%w: key is required", ErrInvalidCommand)
	}
	_, err := d.store.Apply(ctx, requestID, func(tx *store.Tx) error {
		save := tx.SaveDraft
		if p.Payload == nil || string(p.Payload) == "null" {
			p.Payload = nil
			save = func(key string, _ json.RawMessage) error { return tx.DeleteDraft(key) }
		}
		if err := save(p.Key, p.Payload); err != nil {
			return err
		}
		return tx.Append(store.NewEvent{Kind: store.DraftUpdated, Payload: p})
	})
	return err
}

type preferencePayload struct {
	Key   string          `json:"key"`
	Value json.RawMessage `json:"value"`
}

func (d *Dispatcher) savePreference(ctx context.Context, requestID string, p preferencePayload) error {
	if strings.TrimSpace(p.Key) == "" || p.Value == nil {
		return fmt.Errorf("%w: key and value are required", ErrInvalidCommand)
	}
	if _, err := commandPreference(p.Key, p.Value); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidCommand, err)
	}
	_, err := d.store.Apply(ctx, requestID, func(tx *store.Tx) error {
		if err := tx.SavePreference(p.Key, p.Value); err != nil {
			return err
		}
		return tx.Append(store.NewEvent{Kind: store.PreferencesUpdated, Payload: p})
	})
	return err
}

func commandPreference(key string, value json.RawMessage) (hostrunner.Command, error) {
	validate := hostrunner.Command.Validate
	switch key {
	case repositoryCommandPreference:
	case worktreeCommandPreference:
		validate = hostrunner.Command.ValidateWorktree
	default:
		return nil, nil
	}
	var command hostrunner.Command
	if err := json.Unmarshal(value, &command); err != nil {
		return nil, fmt.Errorf("%s: %w", key, err)
	}
	if command == nil {
		return nil, nil
	}
	return command, validate(command)
}

func PreferredCommands(st *store.Store) func(context.Context) (hostrunner.Commands, error) {
	return func(ctx context.Context) (hostrunner.Commands, error) {
		var commands hostrunner.Commands
		for key, command := range map[string]*hostrunner.Command{
			repositoryCommandPreference: &commands.Repositories,
			worktreeCommandPreference:   &commands.Worktree,
		} {
			value, found, err := st.Preference(ctx, key)
			if err != nil {
				return commands, err
			}
			if !found {
				continue
			}
			if *command, err = commandPreference(key, value); err != nil {
				return commands, err
			}
		}
		return commands, nil
	}
}

type queryResult struct {
	Type      string `json:"type"`
	RequestID string `json:"requestId"`
	Kind      string `json:"kind"`
	Data      any    `json:"data"`
	Error     string `json:"error,omitempty"`
}

func (d *Dispatcher) query(command Command, host string, run func(context.Context) (any, error)) error {
	if err := requireLocal(host); err != nil {
		return err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := d.ctx.Err(); err != nil {
		return err
	}
	d.queries.Go(func() {
		result := queryResult{Type: "query.result", RequestID: command.RequestID, Kind: command.Type}
		if data, err := run(d.ctx); err != nil {
			result.Error = err.Error()
		} else {
			result.Data = data
		}
		d.hub.PublishFrame(result)
	})
	return nil
}
