package server

import (
	"cmp"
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

type DispatcherOptions struct {
	Store     *store.Store
	Manager   *acp.Manager
	Runner    *hostrunner.Runner
	Hub       *Hub
	Terminals *Terminals
	Pairing   Pairing
}

type Dispatcher struct {
	DispatcherOptions

	creating    sync.Mutex
	registering sync.Mutex

	mu      sync.Mutex
	ctx     context.Context
	cancel  context.CancelFunc
	queries sync.WaitGroup
}

func NewDispatcher(options DispatcherOptions) *Dispatcher {
	d := &Dispatcher{DispatcherOptions: options}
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
	return classified(d.dispatch(context.WithoutCancel(ctx), command))
}

func classified(err error) error {
	for _, invalid := range []error{acp.ErrInvalid, hostrunner.ErrInvalidWorkspace, store.ErrHostNotFound} {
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
		return decoded(command, func(p promptPayload) error {
			return d.Manager.Prompt(ctx, command.RequestID, p.SessionID, p.Prompt)
		})
	case "session.clear":
		return decoded(command, func(p sessionPayload) error {
			return d.Manager.Clear(ctx, command.RequestID, p.SessionID)
		})
	case "session.handoff":
		return decoded(command, func(p promptPayload) error {
			return d.Manager.HandOff(ctx, command.RequestID, p.SessionID, p.Prompt)
		})
	case "session.target.set":
		return decoded(command, func(p struct {
			SessionID     string                     `json:"sessionId"`
			Target        string                     `json:"target"`
			ConfigOptions map[string]json.RawMessage `json:"configOptions"`
			ModeID        string                     `json:"modeId"`
		}) error {
			return d.Manager.SetTarget(ctx, command.RequestID, p.SessionID, p.Target, p.ConfigOptions, p.ModeID)
		})
	case "session.queue.add":
		return decoded(command, func(p promptPayload) error {
			return d.Manager.Enqueue(ctx, command.RequestID, p.SessionID, p.Prompt)
		})
	case "session.queue.update":
		return decoded(command, func(p promptPayload) error {
			return d.Manager.UpdateQueued(ctx, command.RequestID, p.SessionID, p.ItemID, p.Prompt)
		})
	case "session.queue.reorder":
		return decoded(command, func(p struct {
			SessionID string   `json:"sessionId"`
			ItemIDs   []string `json:"itemIds"`
		}) error {
			return d.Manager.ReorderQueue(ctx, command.RequestID, p.SessionID, p.ItemIDs)
		})
	case "session.queue.remove":
		return decoded(command, func(p promptPayload) error {
			return d.Manager.RemoveQueued(ctx, command.RequestID, p.SessionID, p.ItemID)
		})
	case "session.steer":
		return decoded(command, func(p promptPayload) error {
			return d.Manager.Steer(ctx, command.RequestID, p.SessionID, p.ItemID, p.Prompt)
		})
	case "session.cancel":
		return decoded(command, func(p sessionPayload) error {
			return d.Manager.Cancel(ctx, command.RequestID, p.SessionID)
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
				return d.Manager.SetMode(ctx, command.RequestID, p.SessionID, p.ModeID)
			}
			return d.Manager.SetConfigOption(ctx, command.RequestID, p.SessionID, p.ConfigID, p.Value)
		})
	case "session.lifecycle.set":
		return decoded(command, func(p struct {
			SessionID string          `json:"sessionId"`
			Lifecycle store.Lifecycle `json:"lifecycle"`
		}) error {
			if err := d.Manager.SetLifecycle(ctx, command.RequestID, p.SessionID, p.Lifecycle); err != nil || p.Lifecycle != store.LifecycleArchived {
				return err
			}
			return d.Terminals.CloseSession(ctx, p.SessionID)
		})
	case "session.rename":
		return decoded(command, func(p struct {
			SessionID string `json:"sessionId"`
			Title     string `json:"title"`
		}) error {
			return d.Manager.Rename(ctx, command.RequestID, p.SessionID, p.Title)
		})
	case "session.read":
		return decoded(command, func(p sessionPayload) error {
			return d.Manager.MarkRead(ctx, command.RequestID, p.SessionID)
		})
	case "permission.respond":
		return decoded(command, func(p struct {
			SessionID    string `json:"sessionId"`
			PermissionID string `json:"permissionId"`
			OptionID     string `json:"optionId"`
		}) error {
			return d.Manager.Respond(ctx, command.RequestID, p.SessionID, p.PermissionID, p.OptionID)
		})
	case "question.respond":
		return decoded(command, func(p struct {
			SessionID  string                `json:"sessionId"`
			QuestionID string                `json:"questionId"`
			Action     string                `json:"action"`
			Answers    map[string]acp.Answer `json:"answers"`
		}) error {
			return d.Manager.Answer(ctx, command.RequestID, p.SessionID, p.QuestionID, p.Action, p.Answers)
		})
	case "artifact.register":
		return decoded(command, func(p artifactPayload) error { return d.registerArtifact(ctx, command.RequestID, p) })
	case "host.save":
		return decoded(command, func(p struct {
			ID string `json:"id"`
		}) error {
			return d.saveHost(ctx, command.RequestID, p.ID, command.Payload)
		})
	case "host.remove":
		return decoded(command, func(p struct {
			ID string `json:"id"`
		}) error {
			return d.removeHost(ctx, command.RequestID, p.ID)
		})
	case "terminal.create":
		return decoded(command, func(p terminalPayload) error { return d.createTerminal(ctx, command.RequestID, p) })
	case "terminal.close":
		return decoded(command, func(p struct {
			TerminalID string `json:"terminalId"`
		}) error {
			return d.Terminals.Close(ctx, command.RequestID, p.TerminalID)
		})
	case "draft.save":
		return decoded(command, func(p draftPayload) error { return d.saveDraft(ctx, command.RequestID, p) })
	case "preferences.save":
		return decoded(command, func(p preferencePayload) error { return d.savePreference(ctx, command.RequestID, p) })
	default:
		return d.publishAnswer(ctx, command)
	}
}

func decoded[P any](command Command, handle func(P) error) error {
	var payload P
	if len(command.Payload) == 0 || string(command.Payload) == "null" {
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

type promptAddress struct {
	SessionID string `json:"sessionId"`
	ItemID    string `json:"itemId"`
}

type promptPayload struct {
	promptAddress
	Prompt store.Prompt
}

func (p *promptPayload) UnmarshalJSON(raw []byte) error {
	if err := json.Unmarshal(raw, &p.promptAddress); err != nil {
		return err
	}
	return json.Unmarshal(raw, &p.Prompt)
}

type createPayload struct {
	SessionID             string                     `json:"sessionId"`
	Host                  *string                    `json:"host"`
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
	d.creating.Lock()
	defer d.creating.Unlock()
	if applied, err := d.Store.Applied(ctx, requestID); err != nil || applied {
		return err
	}
	request := acp.NewSession{
		ID:                    p.SessionID,
		ParentID:              p.ParentID,
		Kind:                  cmp.Or(p.Kind, store.KindMain),
		Title:                 p.Title,
		Target:                p.Target,
		AdditionalDirectories: p.AdditionalDirectories,
		ConfigOptions:         p.ConfigOptions,
		ModeID:                p.ModeID,
	}
	inherited, follows := false, false
	if p.Host != nil {
		request.Host = *p.Host
	}
	if request.Kind != store.KindMain && request.ParentID != "" {
		parent, err := d.Store.Session(ctx, request.ParentID)
		if err != nil {
			return fmt.Errorf("parent: %w", err)
		}
		if p.Host == nil {
			request.Host = parent.Host
		}
		if request.Host == parent.Host && request.Target == "" {
			follows = true
			request.Target = parent.Target
		}
		if request.Host == parent.Host && p.Repository == "" && p.Worktree == "" && !p.NewWorktree {
			inherited = true
			request.Cwd, request.Branch = parent.Cwd, parent.Branch
			if request.AdditionalDirectories == nil {
				request.AdditionalDirectories = parent.AdditionalDirectories
			}
		}
	}
	if !follows {
		if err := d.applyHostDefaults(ctx, &request); err != nil {
			return err
		}
	}
	if err := d.Manager.Validate(ctx, request); err != nil {
		return err
	}
	if !inherited {
		host, err := d.Runner.Host(ctx, request.Host)
		if err != nil {
			return err
		}
		location, err := host.Resolve(ctx, hostrunner.Workspace{
			Repository: p.Repository, Worktree: p.Worktree, NewWorktree: p.NewWorktree,
		})
		if err != nil {
			return err
		}
		request.Cwd, request.Branch = location.Cwd, location.Branch
	}
	return d.Manager.Create(ctx, requestID, request)
}

func (d *Dispatcher) applyHostDefaults(ctx context.Context, request *acp.NewSession) error {
	host, err := d.Store.Host(ctx, request.Host)
	if err != nil {
		return err
	}
	if request.Target == "" {
		request.Target = d.Manager.DefaultTarget(host)
	}
	configured := request.ConfigOptions != nil || request.ModeID != ""
	if configured || host.DefaultTarget != "" && host.DefaultTarget != request.Target {
		return nil
	}
	defaults, err := acp.ParseDefaults(host.DefaultConfig)
	request.ConfigOptions, request.ModeID = defaults.ConfigOptions, defaults.ModeID
	return err
}

type draftPayload struct {
	Key     string          `json:"key"`
	Payload json.RawMessage `json:"payload"`
}

func (d *Dispatcher) saveDraft(ctx context.Context, requestID string, p draftPayload) error {
	if strings.TrimSpace(p.Key) == "" {
		return fmt.Errorf("%w: key is required", ErrInvalidCommand)
	}
	_, err := d.Store.Apply(ctx, requestID, func(tx *store.Tx) error {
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
	_, err := d.Store.Apply(ctx, requestID, func(tx *store.Tx) error {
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
