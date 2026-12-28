package acp

import (
	"cmp"
	"encoding/json"
	"log/slog"
	"slices"

	"github.com/shuymn/chaldea/internal/store"
)

const steeringMethod = "_session/steering"

type steer struct {
	item    store.QueueItem
	sent    bool
	written bool
}

type reply struct {
	*call
	stopReason string
}

func (l *link) prompt(content []contentBlock) (*reply, error) {
	r := &reply{}
	params := map[string]any{"sessionId": l.acpSessionID, "prompt": content}
	pending, err := l.agent.send("session/prompt", params, func(raw json.RawMessage) error {
		var result struct {
			StopReason string `json:"stopReason"`
		}
		err := json.Unmarshal(raw, &result)
		r.stopReason = result.StopReason
		return err
	})
	r.call = pending
	return r, err
}

func (l *link) inject(s *steer, content []contentBlock) (*call, error) {
	c := l.conversation
	params := map[string]any{
		"sessionId": l.acpSessionID, "prompt": content,
		"_meta": map[string]any{"steering": map[string]string{"idleBehavior": "promptRequired"}},
	}
	return l.agent.send(steeringMethod, params, func(raw json.RawMessage) error {
		var result struct {
			Outcome string `json:"outcome"`
		}
		if err := json.Unmarshal(raw, &result); err != nil || result.Outcome != "injected" {
			return err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.landSteers(s)
	})
}

func (t *turn) accepts(prompt store.Prompt) bool {
	command, _ := prompt.SplitCommand()
	if !t.delivered || t.cancelled || command == handoffCommand {
		return false
	}
	return t.link.agent.capabilities.steering || t.link.agent.capabilities.antigravity()
}

func (t *turn) steerOf(itemID string) *steer {
	if t == nil {
		return nil
	}
	index := slices.IndexFunc(t.steers, func(s *steer) bool { return s.item.ID == itemID })
	if index < 0 {
		return nil
	}
	return t.steers[index]
}

func (t *turn) steersWhere(matches func(*steer) bool) []*steer {
	var matching []*steer
	for _, s := range t.steers {
		if matches(s) {
			matching = append(matching, s)
		}
	}
	return matching
}

func (t *turn) delivering() []*steer { return t.steersWhere(func(s *steer) bool { return s.written }) }

func (t *turn) waiting() []*steer { return t.steersWhere(func(s *steer) bool { return !s.sent }) }

func (t *turn) withheld() []*steer {
	return t.steersWhere(func(s *steer) bool { return s.sent && !s.written })
}

func items(steers []*steer) []store.QueueItem {
	queued := make([]store.QueueItem, len(steers))
	for i, s := range steers {
		queued[i] = s.item
	}
	return queued
}

func (t *turn) follow(queue []store.QueueItem) {
	if t == nil {
		return
	}
	t.steers = slices.DeleteFunc(t.steers, func(s *steer) bool {
		if s.sent {
			return false
		}
		index := slices.IndexFunc(queue, func(item store.QueueItem) bool { return item.ID == s.item.ID })
		if index >= 0 {
			s.item = queue[index]
		}
		return index < 0
	})
}

func (c *conversation) interruptible(t *turn) bool {
	return t.link.agent.capabilities.steering || t.active && len(c.requests) == 0
}

func (e *editor) requeue(t *turn, items ...store.QueueItem) error {
	if len(items) == 0 {
		return nil
	}
	queue, err := e.tx.Queue(e.session.ID)
	if err != nil {
		return err
	}
	return e.tx.ReplaceQueue(e.session.ID, slices.Insert(queue, min(t.steered, len(queue)), items...))
}

func (e *editor) unqueue(itemID string) error {
	queue, err := e.tx.Queue(e.session.ID)
	if err != nil {
		return err
	}
	index, err := queuedAt(queue, itemID)
	if err != nil {
		return err
	}
	return e.tx.ReplaceQueue(e.session.ID, slices.Delete(queue, index, index+1))
}

func (c *conversation) active() {
	if t := c.turn; t != nil && !t.active {
		t.active = true
		c.resumeSteers()
	}
}

func (c *conversation) resumeSteers() {
	if t := c.turn; t != nil && len(t.steers) > len(t.delivering()) {
		c.manager.spawn(func() { c.deliverSteers(t) })
	}
}

func (c *conversation) nextSteer(t *turn) *steer {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.turn != t || t.cancelled {
		return nil
	}
	if !c.interruptible(t) {
		c.withhold(t)
		return nil
	}
	index := slices.IndexFunc(t.steers, func(s *steer) bool { return !s.written })
	if index < 0 {
		return nil
	}
	s := t.steers[index]
	if !s.sent {
		if err := c.record(func(e *editor) error { return e.unqueue(s.item.ID) }); err != nil {
			slog.Error("a message could not be claimed", "session", c.id, "error", err)
			return nil
		}
	}
	s.sent, s.written = true, true
	t.inflight++
	return s
}

func (c *conversation) withhold(t *turn) {
	withheld := t.withheld()
	if len(withheld) == 0 {
		return
	}
	if err := c.record(func(e *editor) error { return e.requeue(t, items(withheld)...) }); err != nil {
		slog.Error("a message could not be returned to the queue", "session", c.id, "error", err)
		return
	}
	for _, s := range withheld {
		s.sent = false
	}
}

func (c *conversation) deliverSteers(t *turn) {
	select {
	case <-t.sent:
	case <-t.done:
		return
	}
	t.link.agent.dispatching(func() {
		for s := c.nextSteer(t); s != nil; s = c.nextSteer(t) {
			await := c.sendSteer(t, s)
			if !c.manager.spawn(await) {
				await()
			}
		}
	})
}

func (c *conversation) sendSteer(t *turn, s *steer) (await func()) {
	content, err := t.link.contentOf(c.manager.ctx, "", s.item.Prompt)
	if err != nil {
		return func() { c.steered(t, s, err, "") }
	}
	if t.link.agent.capabilities.steering {
		pending, err := t.link.inject(s, content)
		return func() {
			if err == nil {
				err = pending.wait(c.manager.ctx)
			}
			c.steered(t, s, err, "")
		}
	}
	r, err := t.link.prompt(content)
	if err == nil {
		c.mu.Lock()
		if landErr := c.landSteers(s); landErr != nil {
			slog.Error("a delivered message could not be recorded", "session", c.id, "error", landErr)
		}
		c.mu.Unlock()
	}
	return func() {
		if err == nil {
			err = r.wait(c.manager.ctx)
		}
		c.steered(t, s, err, r.stopReason)
	}
}

func (c *conversation) steered(t *turn, s *steer, err error, stopReason string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err != nil {
		slog.Warn("a message could not join the running turn", "session", c.id, "error", err)
	}
	if err == nil && stopReason != "" {
		t.stopReason = stopReason
	} else if index := slices.Index(t.steers, s); index < 0 {
		t.err = cmp.Or(t.err, err)
	} else if err := c.record(func(e *editor) error { return e.requeue(t, s.item) }); err != nil {
		t.err = cmp.Or(t.err, err)
	} else {
		t.steers = slices.Delete(t.steers, index, index+1)
		t.steered++
	}
	c.settle(t)
}

func (c *conversation) landSteers(only ...*steer) error {
	t := c.turn
	if t == nil {
		return nil
	}
	landed := t.delivering()
	if len(only) > 0 {
		landed = slices.DeleteFunc(landed, func(s *steer) bool { return !slices.Contains(only, s) })
	}
	if len(landed) == 0 {
		return nil
	}
	if err := c.commitAll(); err != nil {
		return err
	}
	if err := c.record(func(e *editor) error { return e.land(t.id, landed) }); err != nil {
		return err
	}
	t.steers = slices.DeleteFunc(t.steers, func(s *steer) bool { return slices.Contains(landed, s) })
	return nil
}

func (e *editor) land(turnID string, landed []*steer) error {
	if len(landed) == 0 {
		return nil
	}
	e.touch()
	for _, s := range landed {
		if err := e.append(store.UserMessage, turnID, s.item.Prompt.SearchText(), s.item.Prompt); err != nil {
			return err
		}
	}
	return nil
}
