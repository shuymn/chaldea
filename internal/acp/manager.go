package acp

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	startTimeout = 2 * time.Minute
	cancelGrace  = 10 * time.Second
	probeIdleTTL = 5 * time.Minute
)

var (
	ErrInvalid = errors.New("invalid request")
	ErrBusy    = errors.New("session is already running a turn")

	errStopped = errors.New("daemon stopped")
)

type Options struct {
	Store      *store.Store
	Targets    map[string]config.Target
	MCPServers []json.RawMessage
	ScratchDir string

	PublishLive func(LiveFrame)
}

type TargetInfo struct {
	ID string `json:"id"`
	projection
}

func newTargetInfo(id string, p projection) TargetInfo {
	if p.ConfigOptions == nil {
		p.ConfigOptions = []json.RawMessage{}
	}
	return TargetInfo{ID: id, projection: p}
}

type Manager struct {
	Options
	ctx    context.Context
	cancel context.CancelCauseFunc
	tasks  sync.WaitGroup

	cancelGrace  time.Duration
	probeIdleTTL time.Duration
	probes       map[string]*probe

	mu            sync.Mutex
	closed        bool
	conversations map[string]*conversation
	projections   map[string]map[string]projection
}

func NewManager(ctx context.Context, options Options) (*Manager, error) {
	m := &Manager{
		Options:       options,
		cancelGrace:   cancelGrace,
		probeIdleTTL:  probeIdleTTL,
		probes:        map[string]*probe{},
		conversations: map[string]*conversation{},
		projections:   map[string]map[string]projection{},
	}
	for id, target := range options.Targets {
		m.probes[id] = newProbe(m, id, target)
	}
	m.ctx, m.cancel = context.WithCancelCause(context.Background())
	if err := m.hydrate(ctx); err != nil {
		return nil, err
	}
	sessions, err := m.Store.Sessions(ctx)
	if err != nil {
		return nil, err
	}
	for _, session := range sessions {
		if err := m.recover(ctx, session); err != nil {
			return nil, err
		}
	}
	return m, nil
}

func (m *Manager) recover(ctx context.Context, session store.Session) error {
	switch session.Status {
	case store.StatusWorking, store.StatusApproval, store.StatusInput:
	default:
		return nil
	}
	return m.Store.Update(ctx, func(tx *store.Tx) error {
		turnID, err := tx.LatestTurn(session.ID)
		if err != nil {
			return err
		}
		unresolved, err := tx.UnresolvedPermissions(session.ID)
		if err != nil {
			return err
		}
		return edit(tx, session.ID, func(e *editor) error {
			for _, p := range unresolved {
				if err := e.resolvePermission(p.ID, p.TurnID, cancelledOutcome); err != nil {
					return err
				}
			}
			return e.finish(turnID, store.TurnFailed, map[string]any{"error": errStopped.Error()})
		})
	})
}

func (m *Manager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	conversations := slices.Collect(maps.Values(m.conversations))
	m.mu.Unlock()
	m.cancel(errStopped)

	var stopping sync.WaitGroup
	for _, c := range conversations {
		stopping.Go(c.shutdown)
	}
	for _, p := range m.probes {
		stopping.Go(p.shutdown)
	}
	stopping.Wait()
	m.tasks.Wait()
}

func (m *Manager) spawn(task func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.closed {
		m.tasks.Go(task)
	}
}

func (m *Manager) Warm() {
	for target, p := range m.probes {
		m.spawn(func() {
			if err := p.refresh(m.ctx); err != nil && m.ctx.Err() == nil {
				slog.Warn("target could not be warmed", "target", target, "error", err)
			}
		})
	}
}

func (m *Manager) Targets() []TargetInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	targets := make([]TargetInfo, 0, len(m.Options.Targets))
	for id := range m.Options.Targets {
		targets = append(targets, newTargetInfo(id, m.projections[id][baselineKey]))
	}
	slices.SortFunc(targets, func(a, b TargetInfo) int { return cmp.Compare(a.ID, b.ID) })
	return targets
}

type NewSession struct {
	ParentID              string
	Kind                  store.SessionKind
	Title                 string
	Target                string
	Cwd                   string
	Branch                string
	AdditionalDirectories []string
	ConfigOptions         map[string]json.RawMessage
	ModeID                string
}

func (m *Manager) Validate(ctx context.Context, request NewSession) error {
	if _, ok := m.Options.Targets[request.Target]; !ok {
		return fmt.Errorf("%w: unknown target %q", ErrInvalid, request.Target)
	}
	switch request.Kind {
	case store.KindMain:
		if request.ParentID != "" {
			return fmt.Errorf("%w: a main session has no parent", ErrInvalid)
		}
	case store.KindSide, store.KindSubagent:
		if _, err := m.Store.Session(ctx, request.ParentID); err != nil {
			return fmt.Errorf("parent: %w", err)
		}
	default:
		return fmt.Errorf("%w: unknown session kind %q", ErrInvalid, request.Kind)
	}
	for _, directory := range request.AdditionalDirectories {
		if !filepath.IsAbs(directory) {
			return fmt.Errorf("%w: additional directories must be absolute paths", ErrInvalid)
		}
	}
	return validateSelections(request.ConfigOptions)
}

func (m *Manager) Create(ctx context.Context, requestID string, request NewSession) error {
	if err := m.Validate(ctx, request); err != nil {
		return err
	}
	cfg := SessionConfig{
		ConfigOptions:  []json.RawMessage{},
		Selections:     request.ConfigOptions,
		SelectedModeID: request.ModeID,
	}
	if cfg.Selections == nil {
		cfg.Selections = map[string]json.RawMessage{}
	}
	encoded, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	title := strings.TrimSpace(request.Title)
	id := rand.Text()
	applied, err := m.Store.Apply(ctx, requestID, func(tx *store.Tx) error {
		session, err := tx.CreateSession(store.Session{
			ID:                    id,
			ParentID:              request.ParentID,
			Kind:                  request.Kind,
			Title:                 title,
			TitleLocked:           title != "",
			Target:                request.Target,
			Cwd:                   request.Cwd,
			AdditionalDirectories: request.AdditionalDirectories,
			Branch:                request.Branch,
			Status:                store.StatusIdle,
			Lifecycle:             store.LifecycleActive,
			Config:                encoded,
		})
		if err != nil {
			return err
		}
		return tx.Append(store.NewEvent{
			SessionID: id,
			Kind:      store.SessionCreated,
			Payload:   map[string]any{"requestId": requestID, "session": session},
		})
	})
	if err != nil || !applied {
		return err
	}
	c := m.conversation(id)
	m.spawn(c.warm)
	return nil
}

func (m *Manager) conversation(id string) *conversation {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.conversations[id]
	if !ok {
		c = &conversation{manager: m, id: id, starting: make(chan struct{}, 1), permissions: map[string]permission{}}
		m.conversations[id] = c
	}
	return c
}

type Transcript struct {
	store.TranscriptPage
	Live []LiveFrame `json:"live"`
}

func (m *Manager) Transcript(ctx context.Context, sessionID string, beforeSeq int64, maxTurns int) (Transcript, error) {
	c, err := m.existing(ctx, sessionID)
	if err != nil {
		return Transcript{}, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	page, err := m.Store.SessionTranscript(ctx, sessionID, beforeSeq, maxTurns)
	if err != nil || beforeSeq > 0 {
		return Transcript{TranscriptPage: page, Live: []LiveFrame{}}, err
	}
	live, err := c.liveSnapshot()
	return Transcript{TranscriptPage: page, Live: live}, err
}

func (m *Manager) LiveSnapshot(sessionID string) []LiveFrame {
	frames := []LiveFrame{}
	m.mu.Lock()
	c := m.conversations[sessionID]
	m.mu.Unlock()
	if c != nil {
		c.deliverLive(func(frame LiveFrame) { frames = append(frames, frame) })
	}
	return frames
}

func (m *Manager) DeliverLive(deliver func(LiveFrame)) {
	m.mu.Lock()
	conversations := slices.Collect(maps.Values(m.conversations))
	m.mu.Unlock()
	for _, c := range conversations {
		c.deliverLive(deliver)
	}
}

func (m *Manager) existing(ctx context.Context, id string) (*conversation, error) {
	if _, err := m.Store.Session(ctx, id); err != nil {
		return nil, err
	}
	return m.conversation(id), nil
}

func (m *Manager) Prompt(ctx context.Context, requestID, sessionID, text string) error {
	if strings.TrimSpace(text) == "" {
		return fmt.Errorf("%w: text is required", ErrInvalid)
	}
	c, err := m.existing(ctx, sessionID)
	if err != nil {
		return err
	}
	return c.prompt(ctx, requestID, text)
}

func (m *Manager) Cancel(ctx context.Context, requestID, sessionID string) error {
	c, err := m.existing(ctx, sessionID)
	if err != nil {
		return err
	}
	_, err = c.cancel(ctx, requestID, func(*editor) {})
	return err
}

func (m *Manager) Respond(ctx context.Context, requestID, sessionID, permissionID, optionID string) error {
	c, err := m.existing(ctx, sessionID)
	if err != nil {
		return err
	}
	return c.respond(ctx, requestID, permissionID, optionID)
}

func (m *Manager) SetConfigOption(ctx context.Context, requestID, sessionID, configID string, value json.RawMessage) error {
	if err := validateSelections(map[string]json.RawMessage{configID: value}); err != nil {
		return err
	}
	return m.choose(ctx, requestID, sessionID, func(cfg *SessionConfig) error {
		if len(cfg.ConfigOptions) > 0 && !cfg.offersOption(configID) {
			return fmt.Errorf("%w: unknown config option %q", ErrInvalid, configID)
		}
		cfg.Selections[configID] = value
		return nil
	})
}

func (m *Manager) SetMode(ctx context.Context, requestID, sessionID, modeID string) error {
	return m.choose(ctx, requestID, sessionID, func(cfg *SessionConfig) error {
		if modeID == "" || cfg.Modes != nil && !cfg.offersMode(modeID) {
			return fmt.Errorf("%w: unknown mode %q", ErrInvalid, modeID)
		}
		cfg.SelectedModeID = modeID
		return nil
	})
}

func (m *Manager) choose(ctx context.Context, requestID, sessionID string, change func(*SessionConfig) error) error {
	c, err := m.existing(ctx, sessionID)
	if err != nil {
		return err
	}
	return c.choose(ctx, requestID, change)
}

func (m *Manager) SetLifecycle(ctx context.Context, requestID, sessionID string, lifecycle store.Lifecycle) error {
	switch lifecycle {
	case store.LifecycleActive, store.LifecycleSettled, store.LifecycleArchived:
	default:
		return fmt.Errorf("%w: unknown lifecycle %q", ErrInvalid, lifecycle)
	}
	c, err := m.existing(ctx, sessionID)
	if err != nil {
		return err
	}
	change := func(e *editor) {
		e.session.Lifecycle = lifecycle
		e.announce(nil)
	}
	var applied bool
	if lifecycle == store.LifecycleArchived {
		applied, err = c.cancel(ctx, requestID, change)
	} else {
		applied, err = c.apply(ctx, requestID, func(e *editor) error {
			change(e)
			return nil
		})
	}
	if applied && lifecycle != store.LifecycleActive {
		m.spawn(c.release)
	}
	return err
}

func (m *Manager) Rename(ctx context.Context, requestID, sessionID, title string) error {
	title = strings.TrimSpace(title)
	if title == "" {
		return fmt.Errorf("%w: title is required", ErrInvalid)
	}
	return m.modify(ctx, requestID, sessionID, func(session *store.Session) {
		session.Title, session.TitleLocked = title, true
	})
}

func (m *Manager) MarkRead(ctx context.Context, requestID, sessionID string) error {
	return m.modify(ctx, requestID, sessionID, func(session *store.Session) { session.Unread = false })
}

func (m *Manager) modify(ctx context.Context, requestID, sessionID string, change func(*store.Session)) error {
	_, err := m.Store.Apply(ctx, requestID, func(tx *store.Tx) error {
		return edit(tx, sessionID, func(e *editor) error {
			change(&e.session)
			e.announce(nil)
			return nil
		})
	})
	return err
}
