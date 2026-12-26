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
	item store.QueueItem
	sent bool
}

type reply struct {
	*call
	stopReason string
}

func (l *link) prompt(text string) (*reply, error) {
	r := &reply{}
	params := map[string]any{"sessionId": l.acpSessionID, "prompt": textBlocks(text)}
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

func (l *link) inject(s *steer) (*call, error) {
	c := l.conversation
	params := map[string]any{
		"sessionId": l.acpSessionID, "prompt": textBlocks(s.item.Prompt.AgentText()),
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
	if !t.delivered || t.cancelled || command == clearCommand || command == handoffCommand {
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

func (t *turn) delivering() []*steer {
	var sent []*steer
	for _, s := range t.steers {
		if s.sent {
			sent = append(sent, s)
		}
	}
	return sent
}

func (t *turn) follow(queue []store.QueueItem) {
	if t == nil {
		return
	}
	t.steers = slices.DeleteFunc(t.steers, func(s *steer) bool {
		index := slices.IndexFunc(queue, func(item store.QueueItem) bool { return item.ID == s.item.ID })
		if index >= 0 && !s.sent {
			s.item = queue[index]
		}
		return index < 0 && !s.sent
	})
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
	interruptible := t.link.agent.capabilities.steering || t.active && len(c.requests) == 0
	if c.turn != t || t.cancelled || !interruptible {
		return nil
	}
	for _, s := range t.steers {
		if !s.sent {
			s.sent = true
			t.inflight++
			return s
		}
	}
	return nil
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
	if t.link.agent.capabilities.steering {
		pending, err := t.link.inject(s)
		return func() {
			if err == nil {
				err = pending.wait(c.manager.ctx)
			}
			c.steered(t, s, err, "")
		}
	}
	r, err := t.link.prompt(s.item.Prompt.AgentText())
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
	} else if index := slices.Index(t.steers, s); index >= 0 {
		t.steers = slices.Delete(t.steers, index, index+1)
		t.steered++
	} else {
		t.err = cmp.Or(t.err, err)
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
	queue, err := e.tx.Queue(e.session.ID)
	if err != nil {
		return err
	}
	waiting := slices.DeleteFunc(slices.Clone(queue), func(item store.QueueItem) bool {
		return slices.ContainsFunc(landed, func(s *steer) bool { return s.item.ID == item.ID })
	})
	if len(waiting) < len(queue) {
		if err := e.tx.ReplaceQueue(e.session.ID, waiting); err != nil {
			return err
		}
	}
	e.touch()
	for _, s := range landed {
		if err := e.append(store.UserMessage, turnID, s.item.Prompt.SearchText(), s.item.Prompt); err != nil {
			return err
		}
	}
	return nil
}
