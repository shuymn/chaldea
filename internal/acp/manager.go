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
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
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

	sessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

type Options struct {
	Store       *store.Store
	Attachments AttachmentSource
	Targets     map[string]config.Target
	MCPServers  []json.RawMessage
	Runner      *hostrunner.Runner
	Tools       ToolGateway

	PublishLive func(LiveFrame)
}

type ToolGateway interface {
	Port() int
	Register(sessionID string) (token string)
	AbortTurn(token string)
	Revoke(token string)
}

type TargetInfo struct {
	ID   string `json:"id"`
	Host string `json:"host"`
	projection
}

func newTargetInfo(key targetKey, p projection) TargetInfo {
	if p.ConfigOptions == nil {
		p.ConfigOptions = []json.RawMessage{}
	}
	return TargetInfo{ID: key.target, Host: key.host, projection: p}
}

type Manager struct {
	Options
	ctx    context.Context
	cancel context.CancelCauseFunc
	tasks  sync.WaitGroup

	cancelGrace  time.Duration
	probeIdleTTL time.Duration
	revalidates  atomic.Bool

	mu            sync.Mutex
	closed        bool
	conversations map[string]*conversation
	probes        map[targetKey]*probe
	projections   map[targetKey]map[string]projection
}

func NewManager(ctx context.Context, options Options) (*Manager, error) {
	m := &Manager{
		Options:       options,
		cancelGrace:   cancelGrace,
		probeIdleTTL:  probeIdleTTL,
		probes:        map[targetKey]*probe{},
		conversations: map[string]*conversation{},
		projections:   map[targetKey]map[string]projection{},
	}
	m.ctx, m.cancel = context.WithCancelCause(context.Background())
	if err := m.hydrate(ctx); err != nil {
		return nil, err
	}
	sessions, err := m.Store.Sessions(ctx)
	if err != nil {
		return nil, err
	}
	byID, unfinished, err := m.unfinishedSessions(ctx, sessions)
	if err != nil {
		return nil, err
	}
	lookup := func(id string) (store.Session, bool) {
		session, ok := byID[id]
		return session, ok
	}
	resumed := map[*conversation]*turn{}
	for _, session := range sessions {
		allowResume := resumable(session) && independent(session, lookup, func(id string) bool { return unfinished[id] })
		t, err := m.recover(ctx, session, allowResume)
		if err != nil {
			return nil, err
		}
		if t != nil {
			resumed[m.conversation(session.ID)] = t
		}
	}
	tree := subagentsByParent(sessions)
	for c, t := range resumed {
		if t.interrupted, err = m.interruptedSubagents(ctx, tree.descendants(c.id), t.sinceSeq); err != nil {
			return nil, err
		}
		for _, child := range t.interrupted {
			t.notifiedSeq = max(t.notifiedSeq, child.seq)
		}
	}
	for c, t := range resumed {
		c.resume(t)
	}
	return m, nil
}

func (m *Manager) unfinishedSessions(ctx context.Context, sessions []store.Session) (byID map[string]store.Session, unfinished map[string]bool, err error) {
	byID = make(map[string]store.Session, len(sessions))
	unfinished = map[string]bool{}
	for _, session := range sessions {
		byID[session.ID] = session
		if !underway(session.Status) {
			continue
		}
		turnID, err := m.Store.UnfinishedTurn(ctx, session.ID)
		if err != nil {
			return nil, nil, err
		}
		unfinished[session.ID] = turnID != ""
	}
	return byID, unfinished, nil
}

func underway(status store.Status) bool {
	switch status {
	case store.StatusWorking, store.StatusApproval, store.StatusInput:
		return true
	default:
		return false
	}
}

func (m *Manager) recover(ctx context.Context, session store.Session, allowResume bool) (resumed *turn, err error) {
	if session.CanCancel {
		if err := m.Store.Update(ctx, func(tx *store.Tx) error {
			session.CanCancel = false
			return tx.SaveSession(session)
		}); err != nil {
			return nil, err
		}
	}
	if !underway(session.Status) {
		return nil, nil
	}
	err = m.Store.Update(ctx, func(tx *store.Tx) error {
		turnID, err := tx.UnfinishedTurn(session.ID)
		if err != nil {
			return err
		}
		unresolved, err := tx.UnresolvedRequests(session.ID)
		if err != nil {
			return err
		}
		if allowResume {
			if resumed, err = revive(tx, session.ID, turnID); err != nil {
				return err
			}
		}
		return edit(tx, session.ID, func(e *editor) error {
			e.session.Status = store.StatusIdle
			if resumed != nil {
				e.session.Status = store.StatusWorking
			}
			for _, r := range unresolved {
				if err := e.resolve(r.IsQuestion, r.ID, r.TurnID, map[string]any{"outcome": cancelledOutcome}); err != nil {
					return err
				}
			}
			if resumed != nil {
				return e.resumeTurn(resumed)
			}
			if turnID == "" {
				return nil
			}
			return e.finish(turnID, store.TurnFailed, store.StatusFailed, map[string]any{"error": errStopped.Error()})
		})
	})
	if err != nil {
		return nil, err
	}
	return resumed, nil
}

func (m *Manager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	m.cancel(errStopped)
	conversations := slices.Collect(maps.Values(m.conversations))
	probes := slices.Collect(maps.Values(m.probes))
	m.mu.Unlock()

	var stopping sync.WaitGroup
	for _, c := range conversations {
		stopping.Go(c.shutdown)
	}
	for _, p := range probes {
		stopping.Go(p.shutdown)
	}
	stopping.Wait()
	m.tasks.Wait()
}

func (m *Manager) spawn(task func()) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.closed {
		m.tasks.Go(task)
	}
	return !m.closed
}

func (m *Manager) target(host, name string) (config.Target, error) {
	configured, ok := m.Options.Targets[name]
	if !ok {
		return config.Target{}, fmt.Errorf("%w: unknown target %q", ErrInvalid, name)
	}
	target, enabled := configured.ForHost(host)
	if !enabled {
		return config.Target{}, fmt.Errorf("%w: target %q is not enabled on this host", ErrInvalid, name)
	}
	return target, nil
}

func (m *Manager) enabledTargets(host string) []targetKey {
	var keys []targetKey
	for _, name := range slices.Sorted(maps.Keys(m.Options.Targets)) {
		if _, enabled := m.Options.Targets[name].ForHost(host); enabled {
			keys = append(keys, targetKey{host: host, target: name})
		}
	}
	return keys
}

func (m *Manager) DefaultTarget(host store.Host) string {
	enabled := m.enabledTargets(host.ID)
	if slices.Contains(enabled, targetKey{host: host.ID, target: host.DefaultTarget}) {
		return host.DefaultTarget
	}
	if len(enabled) == 0 {
		return ""
	}
	return enabled[0].target
}

func (m *Manager) EnabledTargets(host string) []string {
	names := []string{}
	for _, key := range m.enabledTargets(host) {
		names = append(names, key.target)
	}
	return names
}

func (m *Manager) HostDefaults(host store.Host) (HostDefaults, error) {
	return ParseDefaults(host.DefaultConfig, cmp.Or(host.DefaultTarget, m.DefaultTarget(host)))
}

func (m *Manager) NormalizeDefaults(host *store.Host) error {
	defaults, err := m.HostDefaults(*host)
	if err != nil {
		return err
	}
	host.DefaultConfig, err = json.Marshal(defaults)
	return err
}

func (m *Manager) ApplyHostDefaults(ctx context.Context, request *NewSession) error {
	host, err := m.Store.Host(ctx, request.Host)
	if err != nil {
		return err
	}
	if request.Target == "" {
		request.Target = m.DefaultTarget(host)
	}
	if request.ConfigOptions != nil || request.ModeID != "" {
		return nil
	}
	defaults, err := m.HostDefaults(host)
	chosen := defaults.ForTarget(request.Target)
	request.ConfigOptions, request.ModeID = chosen.ConfigOptions, chosen.ModeID
	return err
}

func (m *Manager) Warm() {
	m.revalidates.Store(true)
	for _, key := range m.enabledTargets(store.LocalHost.ID) {
		p, err := m.probe(key)
		if err != nil {
			if !errors.Is(err, errStopped) {
				slog.Warn("target could not be warmed", "host", key.host, "target", key.target, "error", err)
			}
			continue
		}
		p.revalidate()
	}
}

func (m *Manager) Targets() []TargetInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	targets := []TargetInfo{}
	for _, key := range m.enabledTargets(store.LocalHost.ID) {
		targets = append(targets, newTargetInfo(key, m.projections[key][baselineKey]))
	}
	return targets
}

type CatalogTarget struct {
	ID    string   `json:"id"`
	Hosts []string `json:"hosts"`
}

func (m *Manager) TargetCatalog() []CatalogTarget {
	catalog := []CatalogTarget{}
	for _, name := range slices.Sorted(maps.Keys(m.Options.Targets)) {
		entry := CatalogTarget{ID: name, Hosts: []string{}}
		for _, host := range m.Options.Targets[name].Hosts {
			if host == config.LocalHostAlias {
				host = store.LocalHost.ID
			}
			entry.Hosts = append(entry.Hosts, host)
		}
		catalog = append(catalog, entry)
	}
	return catalog
}

type NewSession struct {
	ID                    string
	Host                  string
	ParentID              string
	HandoffFrom           string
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
	if _, err := m.target(request.Host, request.Target); err != nil {
		return err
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
	if request.ID != "" && !sessionIDPattern.MatchString(request.ID) {
		return fmt.Errorf("%w: a session id has 1 to 64 letters, digits, hyphens or underscores", ErrInvalid)
	}
	if _, err := m.Runner.Host(ctx, request.Host); err != nil {
		return err
	}
	for _, directory := range request.AdditionalDirectories {
		if !filepath.IsAbs(directory) {
			return fmt.Errorf("%w: additional directories must be absolute paths", ErrInvalid)
		}
	}
	return validateSelections(request.ConfigOptions)
}

func (s NewSession) briefedBy() string {
	if s.Kind == store.KindSide {
		return s.ParentID
	}
	return s.HandoffFrom
}

func newSessionConfig(selections map[string]json.RawMessage, modeID string) SessionConfig {
	if selections == nil {
		selections = map[string]json.RawMessage{}
	}
	return SessionConfig{ConfigOptions: []json.RawMessage{}, Selections: selections, SelectedModeID: modeID}
}

func (m *Manager) Create(ctx context.Context, requestID string, request NewSession) error {
	if err := m.Validate(ctx, request); err != nil {
		return err
	}
	cfg := newSessionConfig(request.ConfigOptions, request.ModeID)
	var source briefingSource
	originID := request.briefedBy()
	if originID != "" {
		origin, err := m.Store.Session(ctx, originID)
		if err != nil {
			return err
		}
		if source, err = m.briefingFrom(origin); err != nil {
			return err
		}
		baseline, _ := m.cached(targetKey{request.Host, request.Target}, baselineKey)
		cfg.project(baseline)
	}
	encoded, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	title := strings.TrimSpace(request.Title)
	id := cmp.Or(request.ID, rand.Text())
	applied, err := m.Store.Apply(ctx, requestID, func(tx *store.Tx) error {
		if _, err := tx.Session(id); !errors.Is(err, store.ErrSessionNotFound) {
			return cmp.Or(err, fmt.Errorf("%w: session %q already exists", ErrInvalid, id))
		}
		return createSession(tx, requestID, store.Session{
			ID:                    id,
			ParentID:              request.ParentID,
			Kind:                  request.Kind,
			Title:                 title,
			TitleLocked:           title != "",
			Host:                  request.Host,
			Target:                request.Target,
			Cwd:                   request.Cwd,
			AdditionalDirectories: request.AdditionalDirectories,
			Branch:                request.Branch,
			Status:                store.StatusIdle,
			Lifecycle:             store.LifecycleActive,
			Config:                encoded,
			PendingHandoffFrom:    source.target,
			PendingHandoffModel:   source.model,
			PendingHandoffSession: source.session,
		})
	})
	if err != nil || !applied || originID != "" {
		return err
	}
	c := m.conversation(id)
	m.spawn(c.warm)
	return nil
}

func createSession(tx *store.Tx, requestID string, session store.Session) error {
	session, err := tx.CreateSession(session)
	if err != nil {
		return err
	}
	return tx.Append(store.NewEvent{
		SessionID: session.ID,
		Kind:      store.SessionCreated,
		Payload:   map[string]any{"requestId": requestID, "session": session},
	})
}

func (m *Manager) conversation(id string) *conversation {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.conversations[id]
	if !ok {
		c = &conversation{
			manager: m, id: id, starting: make(chan struct{}, 1),
			requests: map[string]request{}, messages: map[string]bool{},
		}
		m.conversations[id] = c
	}
	return c
}

func (m *Manager) conversationIfExists(id string) *conversation {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.conversations[id]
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
	if c := m.conversationIfExists(sessionID); c != nil {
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

func (m *Manager) withPrompt(ctx context.Context, sessionID string, prompt store.Prompt, use func(*conversation) error) error {
	if err := prompt.Validate(); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	return m.with(ctx, sessionID, use)
}

func (m *Manager) with(ctx context.Context, sessionID string, use func(*conversation) error) error {
	c, err := m.existing(ctx, sessionID)
	if err != nil {
		return err
	}
	return use(c)
}

func (m *Manager) Prompt(ctx context.Context, requestID, sessionID string, prompt store.Prompt) error {
	return m.withPrompt(ctx, sessionID, prompt, func(c *conversation) error {
		_, err := c.prompt(ctx, requestID, prompt)
		return err
	})
}

func (m *Manager) HandOff(ctx context.Context, requestID, sessionID string, prompt store.Prompt) error {
	command := store.PromptPart{Text: handoffCommand + " "}
	return m.Prompt(ctx, requestID, sessionID, store.NewPrompt(slices.Concat([]store.PromptPart{command}, prompt.Parts)...))
}

func (m *Manager) SetTarget(ctx context.Context, requestID, sessionID, target string, selections map[string]json.RawMessage, modeID string) error {
	session, err := m.Store.Session(ctx, sessionID)
	if err != nil {
		return err
	}
	if _, err := m.target(session.Host, target); err != nil {
		return err
	}
	if err := validateSelections(selections); err != nil {
		return err
	}
	return m.with(ctx, sessionID, func(c *conversation) error {
		return c.retarget(ctx, requestID, target, newSessionConfig(selections, modeID))
	})
}

func (m *Manager) Enqueue(ctx context.Context, requestID, sessionID string, prompt store.Prompt) error {
	return m.withPrompt(ctx, sessionID, prompt, func(c *conversation) error { return c.enqueue(ctx, requestID, prompt) })
}

func (m *Manager) Steer(ctx context.Context, requestID, sessionID, itemID string, prompt store.Prompt) error {
	steer := func(c *conversation) error { return c.steer(ctx, requestID, itemID, prompt) }
	if itemID != "" {
		return m.with(ctx, sessionID, steer)
	}
	return m.withPrompt(ctx, sessionID, prompt, steer)
}

func (m *Manager) UpdateQueued(ctx context.Context, requestID, sessionID, itemID string, prompt store.Prompt) error {
	return m.withPrompt(ctx, sessionID, prompt, func(c *conversation) error {
		return c.changeQueue(ctx, requestID, func(queue []store.QueueItem) ([]store.QueueItem, error) {
			index, err := queuedAt(queue, itemID)
			if err == nil {
				queue[index].Prompt = prompt
			}
			return queue, err
		})
	})
}

func (m *Manager) ReorderQueue(ctx context.Context, requestID, sessionID string, itemIDs []string) error {
	return m.with(ctx, sessionID, func(c *conversation) error {
		return c.changeQueue(ctx, requestID, func(queue []store.QueueItem) ([]store.QueueItem, error) {
			return reordered(queue, itemIDs)
		})
	})
}

func (m *Manager) RemoveQueued(ctx context.Context, requestID, sessionID, itemID string) error {
	return m.with(ctx, sessionID, func(c *conversation) error {
		return c.changeQueue(ctx, requestID, func(queue []store.QueueItem) ([]store.QueueItem, error) {
			index, err := queuedAt(queue, itemID)
			if err != nil {
				return nil, err
			}
			return slices.Delete(queue, index, index+1), nil
		})
	})
}

func (m *Manager) RegisterArtifact(ctx context.Context, requestID, sessionID, turnID string, artifact store.Artifact) (applied bool, err error) {
	err = m.with(ctx, sessionID, func(c *conversation) error {
		applied, err = c.register(ctx, requestID, turnID, artifact)
		return err
	})
	return applied, err
}

func (m *Manager) Cancel(ctx context.Context, requestID, sessionID string) error {
	c, err := m.existing(ctx, sessionID)
	if err != nil {
		return err
	}
	_, err = c.cancel(ctx, requestID, func(e *editor) error {
		if e.session.ReadOnly && !e.session.CanCancel {
			return fmt.Errorf("%w: the subagent cannot be stopped", ErrInvalid)
		}
		return e.tx.ReturnQueue(e.session.ID)
	})
	return err
}

func (m *Manager) Respond(ctx context.Context, requestID, sessionID, permissionID, optionID string) error {
	return m.with(ctx, sessionID, func(c *conversation) error {
		return c.respond(ctx, requestID, permissionID, false, outcome{Outcome: "selected", OptionID: optionID})
	})
}

func (m *Manager) Answer(ctx context.Context, requestID, sessionID, questionID, action string, answers map[string]Answer) error {
	var result outcome
	switch action {
	case "accept":
		result = outcome{Outcome: answered, Answers: answers}
	case "decline":
		result = outcome{Outcome: declined}
	default:
		return fmt.Errorf("%w: a question is accepted or declined", ErrInvalid)
	}
	return m.with(ctx, sessionID, func(c *conversation) error {
		return c.respond(ctx, requestID, questionID, true, result)
	})
}

func (m *Manager) SetConfigOption(ctx context.Context, requestID, sessionID, configID string, value json.RawMessage) error {
	if err := validateSelections(map[string]json.RawMessage{configID: value}); err != nil {
		return err
	}
	return m.choose(ctx, requestID, sessionID, func(cfg *SessionConfig, offers catalogs) error {
		if !offers.option(configID) {
			return fmt.Errorf("%w: unknown config option %q", ErrInvalid, configID)
		}
		cfg.Selections[configID] = value
		if offers.isModeOption(configID) {
			cfg.SelectedModeID = ""
		}
		return nil
	})
}

func (m *Manager) SetMode(ctx context.Context, requestID, sessionID, modeID string) error {
	return m.choose(ctx, requestID, sessionID, func(cfg *SessionConfig, offers catalogs) error {
		if modeID == "" || !offers.mode(modeID) {
			return fmt.Errorf("%w: unknown mode %q", ErrInvalid, modeID)
		}
		cfg.SelectedModeID = modeID
		maps.DeleteFunc(cfg.Selections, func(id string, _ json.RawMessage) bool { return offers.isModeOption(id) })
		return nil
	})
}

func (m *Manager) choose(ctx context.Context, requestID, sessionID string, change func(*SessionConfig, catalogs) error) error {
	c, err := m.existing(ctx, sessionID)
	if err != nil {
		return err
	}
	if err := c.choose(ctx, requestID, change); err != nil {
		return err
	}
	c.grantOpenRequests(context.WithoutCancel(ctx))
	return nil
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
	return c.setLifecycle(ctx, requestID, lifecycle)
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
