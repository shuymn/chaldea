package acp

import (
	"context"
	"encoding/json"
	"maps"
	"time"

	"github.com/shuymn/chaldea/internal/store"
)

const (
	resumedTurnPrompt = "The Chaldea daemon restarted while this turn was in progress, stopping the previous agent process and any running commands. " +
		"Inspect the current workspace state before repeating edits or commands with side effects, and continue the interrupted turn. " +
		"If the turn's goal was to build or restart Chaldea and that restart has now taken place, verify the result instead of restarting it again."

	repeatedRequestPreface = "\n\nIf your record of this turn is incomplete, read it with the chaldea MCP tool `history_read`. " +
		"The user's request for the interrupted turn is repeated below; it is not a new request.\n\n---\n\n"
)

func resumable(session store.Session) bool {
	return !session.ReadOnly && (session.Kind == store.KindMain || session.Kind == store.KindSide) && session.Lifecycle == store.LifecycleActive
}

func (c *conversation) suspend(t *turn) error {
	if c.turn != t {
		return nil
	}
	session, err := c.manager.Store.Session(context.Background(), c.id)
	if err != nil || t.resumed || !resumable(session) {
		return c.finish(t, store.TurnFailed, map[string]any{"error": errStopped.Error()})
	}
	c.turn = nil
	t.stop()
	close(t.done)
	open := maps.Clone(c.requests)
	c.withdraw(open)
	streamed := c.live.all(c.id, t.id)
	c.live = liveBuffer{}
	suspended := store.SuspendedTurn{Delivered: t.delivered}
	if carried := c.undelivered; !t.delivered && len(carried.Parts) > 0 {
		suspended.Undelivered = &carried
	}
	c.undelivered = store.Prompt{}
	err = c.record(func(e *editor) error {
		if !resumable(e.session) {
			return errStopped
		}
		if err := appendAll(e.tx, streamed); err != nil {
			return err
		}
		if err := e.failTools(t); err != nil {
			return err
		}
		if err := e.land(t.id, t.delivering()); err != nil {
			return err
		}
		if err := e.requeue(t, items(t.withheld())...); err != nil {
			return err
		}
		e.session.Status = store.StatusWorking
		if err := e.cancelRequests(open); err != nil {
			return err
		}
		if t.handoff != nil && !t.delivered {
			t.handoff.restore(e)
		}
		e.touch()
		return e.append(store.TurnSuspended, t.id, "", suspended)
	})
	if err != nil {
		return err
	}
	t.steers = nil
	return nil
}

func (e *editor) failTools(t *turn) error {
	for _, id := range t.tools.unsettled() {
		if err := e.tx.Append(store.NewEvent{
			SessionID: e.session.ID, TurnID: t.id, Kind: store.ToolUpdate, Outcome: true,
			Payload: map[string]string{"sessionUpdate": "tool_call_update", "toolCallId": id, "status": "failed"},
		}); err != nil {
			return err
		}
		t.tools.observe(id, "", "", "failed")
	}
	return nil
}

func revive(tx *store.Tx, session store.Session, turnID string) (*turn, error) {
	if turnID == "" || !resumable(session) {
		return nil, nil
	}
	interrupted, suspended, err := tx.InterruptedTurn(session.ID, turnID)
	if err != nil || !suspended {
		return nil, err
	}
	startedAt, err := time.Parse(time.RFC3339Nano, interrupted.StartedAt)
	if err != nil {
		return nil, err
	}
	t := &turn{
		id: turnID, prompt: interrupted.Prompt, startedAt: startedAt, sent: make(chan struct{}), done: make(chan struct{}),
		resumed: true, wasDelivered: interrupted.Suspended.Delivered,
	}
	for _, raw := range interrupted.Tools {
		var call toolCall
		if err := json.Unmarshal(raw, &call); err != nil {
			return nil, err
		}
		t.tools.observe(call.ID, call.Kind, call.Title, call.Status)
	}
	return t, nil
}

func (e *editor) resumeTurn(t *turn) error {
	if err := e.failTools(t); err != nil {
		return err
	}
	e.touch()
	return e.append(store.TurnResumed, t.id, "", map[string]any{"delivered": t.wasDelivered})
}

func (c *conversation) resume(t *turn) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.proceed(continuation{turn: t})
}

func (t *turn) request(images bool) store.Prompt {
	switch {
	case !t.wasDelivered:
		return t.prompt
	case t.handoff != nil:
		return store.TextPrompt(resumedTurnPrompt)
	}
	parts := []store.PromptPart{{Text: resumedTurnPrompt + repeatedRequestPreface + t.prompt.AgentText()}}
	for _, part := range t.prompt.Parts {
		if images && part.Attachment != nil {
			parts = append(parts, part)
		}
	}
	return store.NewPrompt(parts...)
}
