package acp

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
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
	return !session.ReadOnly && (session.Kind == store.KindMain || session.Kind == store.KindSide || session.Kind == store.KindSubagent) && session.Lifecycle == store.LifecycleActive
}

func independent(session store.Session, lookup func(string) (store.Session, bool), busy func(string) bool) bool {
	if session.Kind == store.KindMain || session.Kind == store.KindSide {
		return true
	}
	visited := map[string]bool{session.ID: true}
	for current := session; current.Kind == store.KindSubagent; {
		if current.ParentID == "" || visited[current.ParentID] {
			return false
		}
		parent, ok := lookup(current.ParentID)
		if !ok || busy(parent.ID) {
			return false
		}
		if parent.Kind == store.KindMain || parent.Kind == store.KindSide {
			return true
		}
		visited[parent.ID] = true
		current = parent
	}
	return false
}

func (c *conversation) canSuspend(session store.Session) bool {
	lookup := func(id string) (store.Session, bool) {
		ancestor, err := c.manager.Store.Session(context.Background(), id)
		return ancestor, err == nil
	}
	return resumable(session) && independent(session, lookup, c.manager.ranAtStop)
}

func (m *Manager) ranAtStop(sessionID string) bool {
	if c := m.conversationIfExists(sessionID); c != nil {
		return c.running.Load()
	}
	turnID, err := m.Store.UnfinishedTurn(context.Background(), sessionID)
	return err != nil || turnID != ""
}

func (c *conversation) suspend(t *turn) error {
	if c.turn != t {
		return nil
	}
	session, err := c.manager.Store.Session(context.Background(), c.id)
	if err != nil || !c.canSuspend(session) {
		return c.finish(t, store.TurnFailed, map[string]any{"error": errStopped.Error()})
	}
	c.turn = nil
	t.stop()
	close(t.done)
	open := maps.Clone(c.requests)
	c.withdraw(open)
	streamed := c.live.all(c.id, t.id)
	c.live = liveBuffer{}
	delivered := t.delivered || t.wasDelivered
	suspended := store.SuspendedTurn{Delivered: delivered, SinceSeq: t.sinceSeq}
	if t.delivered && t.reportsInterrupted() {
		suspended.SinceSeq = max(t.sinceSeq, t.notifiedSeq)
	}
	if carried := c.undelivered; !delivered && len(carried.Parts) > 0 {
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

func revive(tx *store.Tx, sessionID, turnID string) (*turn, error) {
	if turnID == "" {
		return nil, nil
	}
	interrupted, suspended, err := tx.InterruptedTurn(sessionID, turnID)
	if err != nil || !suspended {
		return nil, err
	}
	startedAt, err := time.Parse(time.RFC3339Nano, interrupted.StartedAt)
	if err != nil {
		return nil, err
	}
	t := &turn{
		id: turnID, prompt: interrupted.Prompt, startedAt: startedAt, sent: make(chan struct{}), done: make(chan struct{}),
		wasDelivered: interrupted.Suspended.Delivered, undelivered: interrupted.Suspended.Undelivered,
		sinceSeq: cmp.Or(interrupted.Suspended.SinceSeq, interrupted.StartSeq),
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
	if err := e.append(store.TurnResumed, t.id, "", map[string]any{"delivered": t.wasDelivered}); err != nil {
		return err
	}
	t.notifiedSeq = max(t.sinceSeq, e.tx.LastAppendedSeq())
	return nil
}

func (c *conversation) resume(t *turn) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if t.undelivered != nil {
		c.undelivered = t.undelivered.Then(c.undelivered)
		t.undelivered = nil
	}
	c.proceed(continuation{turn: t})
}

func (t *turn) reportsInterrupted() bool {
	return t.wasDelivered || !compacts(t.prompt)
}

func (t *turn) request(images bool) store.Prompt {
	switch {
	case !t.wasDelivered && (!t.reportsInterrupted() || len(t.interrupted) == 0):
		return t.prompt
	case !t.wasDelivered:
		return t.prompt.Then(store.TextPrompt("---\n\n" + strings.TrimPrefix(interruptedSubagentsNotice(t.interrupted), "\n\n")))
	case t.handoff != nil:
		return store.TextPrompt(t.resumedNotice())
	}
	parts := []store.PromptPart{{Text: t.resumedNotice() + repeatedRequestPreface + t.prompt.AgentText()}}
	for _, part := range t.prompt.Parts {
		if images && part.Attachment != nil {
			parts = append(parts, part)
		}
	}
	return store.NewPrompt(parts...)
}

type interruptedSubagent struct {
	id, title, target string

	createdAt string
	seq       int64
}

func (m *Manager) interruptedSubagents(ctx context.Context, descendants []store.Session, sinceSeq int64) ([]interruptedSubagent, error) {
	var interrupted []interruptedSubagent
	for _, child := range descendants {
		seq, err := m.Store.StoppedTurnSeq(ctx, child.ID, errStopped.Error())
		if err != nil {
			return nil, err
		}
		if seq > sinceSeq {
			interrupted = append(interrupted, interruptedSubagent{
				id: child.ID, title: child.Title, target: child.Target, createdAt: child.CreatedAt, seq: seq,
			})
		}
	}
	slices.SortFunc(interrupted, func(a, b interruptedSubagent) int {
		return cmp.Or(cmp.Compare(a.createdAt, b.createdAt), cmp.Compare(a.seq, b.seq), cmp.Compare(a.id, b.id))
	})
	return interrupted, nil
}

func interruptedSubagentsNotice(subagents []interruptedSubagent) string {
	if len(subagents) == 0 {
		return ""
	}
	var notice strings.Builder
	notice.WriteString("\n\nThe following subagent sessions were stopped by the daemon restart and did not resume automatically:\n")
	for _, subagent := range subagents {
		title := ""
		if subagent.title != "" {
			title = strconv.Quote(subagent.title) + ", "
		}
		fmt.Fprintf(&notice, "- `%s` (%starget `%s`)\n", subagent.id, title, subagent.target)
	}
	notice.WriteString("\nInspect each subagent's progress with the chaldea MCP tool `history_read` (passing `sessionId`) " +
		"and check the workspace before repeating its work or spawning a new subagent.")
	return notice.String()
}

func (t *turn) resumedNotice() string {
	return resumedTurnPrompt + interruptedSubagentsNotice(t.interrupted)
}
