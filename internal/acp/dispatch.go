package acp

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/shuymn/chaldea/internal/store"
)

const (
	handoffCommand = "/handoff"
	compactCommand = "/compact"

	endTurn = "end_turn"

	operator = ""
)

type turnStart struct {
	RequestID string       `json:"requestId"`
	Status    store.Status `json:"status"`
	SpawnedBy string       `json:"spawnedBy,omitempty"`
}

func compacts(prompt store.Prompt) bool {
	if slices.ContainsFunc(prompt.Parts, func(part store.PromptPart) bool { return part.Quote != nil || part.Attachment != nil }) {
		return false
	}
	command, _ := prompt.SplitCommand()
	return command == compactCommand
}

type continuation struct {
	turn    *turn
	replace bool
	halt    bool
	steer   *steer
}

type briefingSource struct {
	target  string
	model   string
	session string
}

func (m *Manager) briefingFrom(session store.Session) (briefingSource, error) {
	var cfg SessionConfig
	err := json.Unmarshal(session.Config, &cfg)
	return briefingSource{target: session.Target, model: m.modelOf(session, cfg), session: session.ID}, err
}

func (e *editor) pendingBriefing() briefingSource {
	return briefingSource{
		target: e.session.PendingHandoffFrom, model: e.session.PendingHandoffModel, session: e.session.PendingHandoffSession,
	}
}

func (e *editor) awaitBriefing(source briefingSource) {
	e.session.PendingHandoffFrom, e.session.PendingHandoffModel = source.target, source.model
	e.session.PendingHandoffSession = source.session
}

type handoff struct {
	source   briefingSource
	briefing string
}

func (h *handoff) restore(e *editor) {
	e.awaitBriefing(h.source)
	e.announce(nil)
}

func (t *turn) preface() string {
	if t.handoff == nil {
		return ""
	}
	if t.wasDelivered {
		return t.handoff.briefing + "\n\n---\n"
	}
	return t.handoff.briefing + "\n\n---\nThe user's new message follows.\n\n"
}

func (c *conversation) submit(ctx context.Context, requestID string, decide func(*editor) (continuation, error)) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.flushDetached(); err != nil {
		return err
	}
	var next continuation
	applied, err := c.apply(ctx, requestID, func(e *editor) (err error) {
		if err := e.writable(); err != nil {
			return err
		}
		next, err = decide(e)
		return err
	})
	if err != nil || !applied {
		return err
	}
	c.proceed(next)
	return nil
}

func (c *conversation) proceed(next continuation) {
	if next.halt {
		c.turn.steered++
		c.turn.superseded = c.turn.superseded || !c.turn.cancelled
		c.halt()
	}
	if next.replace {
		c.detach()
	}
	if next.steer != nil {
		c.turn.steers = append(c.turn.steers, next.steer)
		c.resumeSteers()
	}
	if t := next.turn; t != nil {
		t.ctx, t.stop = context.WithCancel(c.manager.ctx)
		c.turn = t
		c.running.Store(true)
		if !c.manager.spawn(func() { c.run(t) }) {
			c.end(t, errStopped)
		}
	}
}

func (c *conversation) prompt(ctx context.Context, requestID string, prompt store.Prompt) (*turn, error) {
	return c.promptFrom(ctx, requestID, prompt, operator)
}

func (c *conversation) promptFrom(ctx context.Context, requestID string, prompt store.Prompt, spawnedBy string) (started *turn, err error) {
	err = c.submit(ctx, requestID, func(e *editor) (continuation, error) {
		if c.turn != nil {
			return continuation{}, ErrBusy
		}
		next, err := c.dispatch(e, requestID, prompt, spawnedBy)
		started = next.turn
		return next, err
	})
	return started, err
}

func (c *conversation) dispatch(e *editor, requestID string, prompt store.Prompt, spawnedBy string) (next continuation, err error) {
	command, rest := prompt.SplitCommand()
	status := c.statusOver(store.StatusWorking)
	if command == handoffCommand {
		if err := c.requestHandoff(e); err != nil {
			return next, err
		}
		next.replace, status = true, store.StatusWorking
		prompt = rest
		if prompt.Validate() != nil {
			e.announce(nil)
			return next, nil
		}
	}
	next.turn, err = c.begin(e, requestID, prompt, status, spawnedBy)
	return next, err
}

func (c *conversation) begin(e *editor, requestID string, prompt store.Prompt, status store.Status, spawnedBy string) (*turn, error) {
	t := &turn{id: rand.Text(), prompt: prompt, startedAt: time.Now(), sent: make(chan struct{}), done: make(chan struct{})}
	e.session.Status = status
	e.touch()
	if e.session.Title == "" && !e.session.TitleLocked {
		e.session.Title = firstLine(prompt.Summary())
		e.announce(nil)
	}
	if err := e.append(store.TurnStarted, t.id, "", turnStart{RequestID: requestID, Status: status, SpawnedBy: spawnedBy}); err != nil {
		return nil, err
	}
	if e.session.PendingHandoffFrom != "" && e.session.PendingHandoffSession == "" {
		if err := c.handOff(e, t); err != nil {
			return nil, err
		}
	}
	return t, e.append(store.UserMessage, t.id, prompt.SearchText(), prompt)
}

func (c *conversation) handOff(e *editor, t *turn) error {
	source, origin := e.pendingBriefing(), e.session
	if source.session != "" {
		var err error
		if origin, err = e.tx.Session(source.session); err != nil {
			return err
		}
	}
	exceptTurnID := t.id
	if t.wasDelivered {
		exceptTurnID = ""
	}
	preview, err := e.tx.HandoffPreview(origin, exceptTurnID, store.HandoffBytes)
	if err != nil {
		return err
	}
	e.awaitBriefing(briefingSource{})
	e.announce(nil)
	if preview.Summary == "" {
		return nil
	}
	t.handoff = &handoff{source: source, briefing: preview.Summary}
	recorded := c.handoffFrom(e, source)
	recorded.Turns, recorded.Summary = preview.Turns, preview.Summary
	return e.append(store.HandoffRecorded, t.id, "", recorded)
}

func (c *conversation) handoffFrom(e *editor, source briefingSource) store.Handoff {
	return store.Handoff{
		FromSession: source.session,
		FromTarget:  source.target,
		FromModel:   source.model,
		ToTarget:    e.session.Target,
		ToModel:     c.manager.modelOf(e.session, e.config),
	}
}

func (c *conversation) briefPending(t *turn) error {
	return c.record(func(e *editor) error {
		if e.session.PendingHandoffFrom == "" {
			return nil
		}
		return c.handOff(e, t)
	})
}

func (m *Manager) modelOf(session store.Session, cfg SessionConfig) string {
	if model := cfg.model(); model != "" {
		return model
	}
	baseline, _ := m.cached(targetKey{session.Host, session.Target}, baselineKey)
	cfg.project(baseline)
	return cfg.model()
}

func (c *conversation) forgetAgentSession(e *editor) error {
	e.session.ACPSessionID = ""
	e.config.Usage = nil
	return c.dismissRequests(e)
}

func (c *conversation) requestHandoff(e *editor) error {
	if e.session.PendingHandoffFrom == "" {
		preview, err := e.tx.HandoffPreview(e.session, "", store.HandoffBytes)
		if err != nil {
			return err
		}
		if preview.Turns > 0 {
			e.awaitBriefing(briefingSource{target: e.session.Target, model: c.manager.modelOf(e.session, e.config)})
		}
	}
	return c.forgetAgentSession(e)
}

func (c *conversation) retarget(ctx context.Context, requestID, target string, cfg SessionConfig) error {
	unstarted := false
	if err := c.submit(ctx, requestID, func(e *editor) (continuation, error) {
		if c.turn != nil {
			return continuation{}, ErrBusy
		}
		if e.session.Target == target {
			return continuation{}, fmt.Errorf("%w: the session already uses %q", ErrInvalid, target)
		}
		if err := c.requestHandoff(e); err != nil {
			return continuation{}, err
		}
		e.session.Target, e.session.Status, e.config = target, store.StatusIdle, cfg
		baseline, _ := c.manager.cached(targetKey{e.session.Host, target}, baselineKey)
		e.config.project(baseline)
		e.touch()
		e.announce(nil)
		unstarted = e.session.PendingHandoffSession != ""
		return continuation{replace: true}, nil
	}); err != nil || unstarted {
		return err
	}
	c.manager.spawn(c.warm)
	return nil
}

func (c *conversation) drain(e *editor) (next continuation, err error) {
	queue, err := e.tx.Queue(c.id)
	if err != nil || len(queue) == 0 {
		return next, err
	}
	for len(queue) > 0 && next.turn == nil {
		head := queue[0]
		queue = queue[1:]
		followed, err := c.dispatch(e, head.ID, head.Prompt, operator)
		if err != nil {
			return next, err
		}
		next.turn, next.replace = followed.turn, next.replace || followed.replace
	}
	return next, e.tx.ReplaceQueue(c.id, queue)
}

func (c *conversation) enqueue(ctx context.Context, requestID string, prompt store.Prompt) error {
	return c.submit(ctx, requestID, func(e *editor) (continuation, error) {
		queue, err := e.tx.Queue(c.id)
		if err != nil {
			return continuation{}, err
		}
		if c.turn == nil && len(queue) == 0 {
			return c.dispatch(e, requestID, prompt, operator)
		}
		queue = append(queue, store.QueueItem{ID: rand.Text(), Prompt: prompt})
		if err := e.tx.ReplaceQueue(c.id, queue); err != nil || c.turn != nil {
			return continuation{}, err
		}
		return c.drain(e)
	})
}

func (c *conversation) steer(ctx context.Context, requestID, itemID string, prompt store.Prompt) error {
	return c.submit(ctx, requestID, func(e *editor) (continuation, error) {
		queue, err := e.tx.Queue(c.id)
		if err != nil {
			return continuation{}, err
		}
		item := store.QueueItem{ID: rand.Text(), Prompt: prompt}
		if itemID != "" {
			if c.turn.steerOf(itemID) != nil {
				return continuation{}, nil
			}
			index, err := queuedAt(queue, itemID)
			if err != nil {
				return continuation{}, err
			}
			item = queue[index]
			queue = slices.Delete(queue, index, index+1)
		}
		if c.turn == nil || c.turn.accepts(item.Prompt) && c.interruptible(c.turn) {
			if itemID != "" {
				if err := e.tx.ReplaceQueue(c.id, queue); err != nil {
					return continuation{}, err
				}
			}
			if c.turn == nil {
				return c.dispatch(e, requestID, item.Prompt, operator)
			}
			return continuation{steer: &steer{item: item, sent: true}}, nil
		}
		position := min(c.turn.steered+len(c.turn.waiting()), len(queue))
		if err := e.tx.ReplaceQueue(c.id, slices.Insert(queue, position, item)); err != nil {
			return continuation{}, err
		}
		if c.turn.accepts(item.Prompt) {
			return continuation{steer: &steer{item: item}}, nil
		}
		return continuation{halt: true}, c.dismissRequests(e)
	})
}

func queuedAt(queue []store.QueueItem, itemID string) (int, error) {
	index := slices.IndexFunc(queue, func(item store.QueueItem) bool { return item.ID == itemID })
	if index < 0 {
		return 0, fmt.Errorf("%w: queue item %q is not waiting", ErrInvalid, itemID)
	}
	return index, nil
}

func (c *conversation) changeQueue(ctx context.Context, requestID string, change func([]store.QueueItem) ([]store.QueueItem, error)) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	var changed []store.QueueItem
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		if err := e.writable(); err != nil {
			return err
		}
		queue, err := e.tx.Queue(c.id)
		if err != nil {
			return err
		}
		if changed, err = change(queue); err != nil {
			return err
		}
		return e.tx.ReplaceQueue(c.id, changed)
	})
	if applied {
		c.turn.follow(changed)
	}
	return err
}

func reordered(queue []store.QueueItem, itemIDs []string) ([]store.QueueItem, error) {
	if len(itemIDs) != len(queue) {
		return nil, fmt.Errorf("%w: the order must name every waiting queue item", ErrInvalid)
	}
	ordered := make([]store.QueueItem, 0, len(queue))
	for _, id := range itemIDs {
		index, err := queuedAt(queue, id)
		if err != nil {
			return nil, err
		}
		ordered = append(ordered, queue[index])
		queue = slices.Delete(queue, index, index+1)
	}
	return ordered, nil
}

func (c *conversation) register(ctx context.Context, requestID, turnID string, artifact store.Artifact) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	streamed := c.live.all(c.id, c.turnID())
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		if turnID == "" {
			latest, err := e.tx.LatestTurn(c.id)
			if err != nil {
				return err
			}
			turnID = latest
		} else if known, err := e.tx.HasTurn(c.id, turnID); err != nil {
			return err
		} else if !known {
			return fmt.Errorf("%w: unknown turn %q", ErrInvalid, turnID)
		}
		if err := appendAll(e.tx, streamed); err != nil {
			return err
		}
		return e.append(store.ArtifactRegistered, turnID, artifact.Title, artifact)
	})
	if applied {
		c.live.saved()
	}
	return applied, err
}
