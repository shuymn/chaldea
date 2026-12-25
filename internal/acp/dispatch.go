package acp

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/shuymn/chaldea/internal/store"
)

const (
	clearCommand   = "/clear"
	handoffCommand = "/handoff"
)

type continuation struct {
	turn    *turn
	replace bool
	halt    bool
	cleared bool
}

type handoff struct {
	fromTarget string
	fromModel  string
	briefing   string
}

func (h *handoff) restore(e *editor) {
	e.session.PendingHandoffFrom, e.session.PendingHandoffModel = h.fromTarget, h.fromModel
	e.announce(nil)
}

func (t *turn) agentText() string {
	text := t.prompt.AgentText()
	if t.handoff == nil {
		return text
	}
	return t.handoff.briefing + "\n\n---\nThe user's new message follows.\n\n" + text
}

func (c *conversation) submit(ctx context.Context, requestID string, decide func(*editor) (continuation, error)) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.flushDetached(); err != nil {
		return err
	}
	var next continuation
	applied, err := c.apply(ctx, requestID, func(e *editor) (err error) {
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
	if t := next.turn; t != nil {
		t.ctx, t.stop = context.WithCancel(c.manager.ctx)
		c.turn = t
		c.manager.spawn(func() { c.run(t) })
	}
}

func (c *conversation) prompt(ctx context.Context, requestID string, prompt store.Prompt) error {
	return c.submit(ctx, requestID, func(e *editor) (continuation, error) {
		if c.turn != nil {
			return continuation{}, ErrBusy
		}
		return c.dispatch(e, requestID, prompt)
	})
}

func (c *conversation) dispatch(e *editor, requestID string, prompt store.Prompt) (next continuation, err error) {
	command, rest := splitCommand(prompt.Text)
	status := c.statusOver(store.StatusWorking)
	switch {
	case command == clearCommand && rest == "" && len(prompt.Quotes) == 0:
		return continuation{replace: true, cleared: true}, c.clear(e)
	case command == handoffCommand:
		if err := c.requestHandoff(e); err != nil {
			return next, err
		}
		next.replace, status = true, store.StatusWorking
		prompt.Text = rest
		if prompt.Validate() != nil {
			e.announce(nil)
			return next, nil
		}
	}
	next.turn, err = c.begin(e, requestID, prompt, status)
	return next, err
}

func splitCommand(text string) (command, rest string) {
	text = strings.TrimSpace(text)
	end := strings.IndexFunc(text, unicode.IsSpace)
	if end < 0 {
		return text, ""
	}
	return text[:end], strings.TrimSpace(text[end:])
}

func (c *conversation) begin(e *editor, requestID string, prompt store.Prompt, status store.Status) (*turn, error) {
	t := &turn{id: rand.Text(), prompt: prompt, startedAt: time.Now(), sent: make(chan struct{}), done: make(chan struct{})}
	e.session.Status = status
	e.touch()
	if e.session.Title == "" && !e.session.TitleLocked {
		e.session.Title = firstLine(prompt.SearchText())
		e.announce(nil)
	}
	if err := e.append(store.TurnStarted, t.id, "", map[string]any{"requestId": requestID, "status": status}); err != nil {
		return nil, err
	}
	if e.session.PendingHandoffFrom != "" {
		if err := c.handOff(e, t); err != nil {
			return nil, err
		}
	}
	return t, e.append(store.UserMessage, t.id, prompt.SearchText(), prompt)
}

func (c *conversation) handOff(e *editor, t *turn) error {
	preview, err := e.tx.HandoffPreview(e.session, store.HandoffBytes)
	if err != nil {
		return err
	}
	t.handoff = &handoff{
		fromTarget: e.session.PendingHandoffFrom, fromModel: e.session.PendingHandoffModel, briefing: preview.Summary,
	}
	e.session.PendingHandoffFrom, e.session.PendingHandoffModel = "", ""
	e.announce(nil)
	return e.append(store.HandoffRecorded, t.id, "", store.Handoff{
		FromTarget: t.handoff.fromTarget,
		FromModel:  t.handoff.fromModel,
		ToTarget:   e.session.Target,
		ToModel:    c.manager.modelOf(e.session, e.config),
		Turns:      preview.Turns,
		Summary:    preview.Summary,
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

func (c *conversation) clear(e *editor) error {
	e.session.PendingHandoffFrom, e.session.PendingHandoffModel = "", ""
	e.touch()
	e.announce(map[string]any{"contextReset": true, "cleared": true})
	return c.forgetAgentSession(e)
}

func (c *conversation) requestHandoff(e *editor) error {
	if e.session.PendingHandoffFrom == "" {
		preview, err := e.tx.HandoffPreview(e.session, store.HandoffBytes)
		if err != nil {
			return err
		}
		if preview.Turns > 0 {
			e.session.PendingHandoffFrom = e.session.Target
			e.session.PendingHandoffModel = c.manager.modelOf(e.session, e.config)
		}
	}
	return c.forgetAgentSession(e)
}

func (c *conversation) retarget(ctx context.Context, requestID, target string, cfg SessionConfig) error {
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
		return continuation{replace: true}, nil
	}); err != nil {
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
		followed, err := c.dispatch(e, head.ID, head.Prompt)
		if err != nil {
			return next, err
		}
		next.turn, next.replace, next.cleared = followed.turn, next.replace || followed.replace, next.cleared || followed.cleared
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
			return c.dispatch(e, requestID, prompt)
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
			index, err := queuedAt(queue, itemID)
			if err != nil {
				return continuation{}, err
			}
			item = queue[index]
			queue = slices.Delete(queue, index, index+1)
		}
		if c.turn == nil {
			if itemID != "" {
				if err := e.tx.ReplaceQueue(c.id, queue); err != nil {
					return continuation{}, err
				}
			}
			return c.dispatch(e, requestID, item.Prompt)
		}
		if err := e.tx.ReplaceQueue(c.id, slices.Insert(queue, min(c.turn.steered, len(queue)), item)); err != nil {
			return continuation{}, err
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
	_, err := c.apply(ctx, requestID, func(e *editor) error {
		queue, err := e.tx.Queue(c.id)
		if err != nil {
			return err
		}
		if queue, err = change(queue); err != nil {
			return err
		}
		return e.tx.ReplaceQueue(c.id, queue)
	})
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

type quoteChip struct {
	ID    string      `json:"id"`
	Label string      `json:"label"`
	Quote store.Quote `json:"quote"`
}

func (e *editor) restoreQueueToDraft() error {
	queue, err := e.tx.Queue(e.session.ID)
	if err != nil || len(queue) == 0 {
		return err
	}
	key := "session:" + e.session.ID
	stored, err := e.tx.Draft(key)
	if err != nil {
		return err
	}
	var draft []any
	if len(stored) > 0 && json.Unmarshal(stored, &draft) != nil {
		draft = []any{string(stored)}
	}
	for _, item := range queue {
		if len(draft) > 0 {
			draft = appendText(draft, "\n\n")
		}
		for _, segment := range item.Segments() {
			if quote := segment.Quote; quote != nil {
				draft = append(draft, quoteChip{ID: rand.Text(), Label: cmp.Or(quote.Title, firstLine(quote.Excerpt)), Quote: *quote})
			} else {
				draft = appendText(draft, segment.Text)
			}
		}
	}
	payload, err := json.Marshal(draft)
	if err != nil {
		return err
	}
	if err := e.tx.SaveDraft(key, payload); err != nil {
		return err
	}
	if err := e.tx.Append(store.NewEvent{Kind: store.DraftUpdated, Payload: map[string]any{"key": key, "payload": json.RawMessage(payload), "restored": true}}); err != nil {
		return err
	}
	return e.tx.ReplaceQueue(e.session.ID, nil)
}

func appendText(draft []any, text string) []any {
	if text == "" {
		return draft
	}
	if last := len(draft) - 1; last >= 0 {
		if previous, ok := draft[last].(string); ok {
			draft[last] = previous + text
			return draft
		}
	}
	return append(draft, text)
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
