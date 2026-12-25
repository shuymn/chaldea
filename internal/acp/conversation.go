package acp

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"sync"
	"time"

	"github.com/shuymn/chaldea/internal/store"
)

type turn struct {
	id        string
	text      string
	startedAt time.Time
	ctx       context.Context
	stop      context.CancelFunc
	sent      chan struct{}
	done      chan struct{}
	link      *link
	cancelled bool
	tools     toolLog
}

type permission struct {
	conn    *conn
	rpcID   json.RawMessage
	turnID  string
	options map[string]bool
}

type outcome struct {
	Outcome  string `json:"outcome"`
	OptionID string `json:"optionId,omitempty"`
}

var cancelledOutcome = outcome{Outcome: "cancelled"}

type conversation struct {
	manager  *Manager
	id       string
	starting chan struct{}

	mu          sync.Mutex
	link        *link
	choosing    int
	turn        *turn
	permissions map[string]permission
	live        liveBuffer
}

func (c *conversation) record(change func(*editor) error) error {
	return c.manager.Store.Update(context.Background(), func(tx *store.Tx) error {
		return edit(tx, c.id, change)
	})
}

func (c *conversation) apply(ctx context.Context, requestID string, change func(*editor) error) (bool, error) {
	return c.manager.Store.Apply(ctx, requestID, func(tx *store.Tx) error {
		return edit(tx, c.id, change)
	})
}

func (c *conversation) prompt(ctx context.Context, requestID, text string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.flushDetached(); err != nil {
		return err
	}
	t := &turn{id: rand.Text(), text: text, startedAt: time.Now(), sent: make(chan struct{}), done: make(chan struct{})}
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		if c.turn != nil {
			return ErrBusy
		}
		e.session.Status = store.StatusWorking
		e.touch()
		if e.session.Title == "" && !e.session.TitleLocked {
			e.session.Title = firstLine(text)
			e.announce(nil)
		}
		if err := e.append(store.TurnStarted, t.id, "", map[string]any{"requestId": requestID}); err != nil {
			return err
		}
		return e.append(store.UserMessage, t.id, text, map[string]string{"text": text})
	})
	if err != nil || !applied {
		return err
	}
	t.ctx, t.stop = context.WithCancel(c.manager.ctx)
	c.turn = t
	c.manager.spawn(func() { c.run(t) })
	return nil
}

func (c *conversation) run(t *turn) {
	err := c.exchange(t)
	if err == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if t.cancelled {
		err = c.complete(t, "cancelled")
	} else {
		err = c.finish(t, store.TurnFailed, map[string]any{"error": err.Error()})
	}
	if err != nil {
		slog.Error("turn result could not be recorded", "session", c.id, "error", err)
	}
}

func (c *conversation) exchange(t *turn) error {
	l, err := c.connect(t.ctx)
	if err != nil {
		return err
	}
	c.mu.Lock()
	if t.cancelled {
		c.mu.Unlock()
		return context.Canceled
	}
	t.link = l
	c.mu.Unlock()

	params := map[string]any{
		"sessionId": l.acpSessionID,
		"prompt":    []map[string]string{{"type": "text", "text": t.text}},
	}
	pending, err := l.agent.send("session/prompt", params, func(raw json.RawMessage) error {
		var result struct {
			StopReason string `json:"stopReason"`
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			return err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.complete(t, result.StopReason)
	})
	close(t.sent)
	if err != nil {
		return err
	}
	return pending.wait(c.manager.ctx)
}

func (c *conversation) complete(t *turn, stopReason string) error {
	return c.finish(t, store.TurnCompleted, map[string]any{"stopReason": stopReason})
}

func (c *conversation) finish(t *turn, kind store.Kind, payload map[string]any) error {
	if c.turn != t {
		return nil
	}
	c.turn = nil
	t.stop()
	close(t.done)
	payload["durationMs"] = time.Since(t.startedAt).Milliseconds()
	payload["tools"] = t.tools.counts()
	payload["lastToolTitle"] = t.tools.lastTitle
	open := c.takePermissions()
	streamed := c.live.all(c.id, t.id)
	c.live = liveBuffer{}
	inactive := false
	err := c.record(func(e *editor) error {
		if err := appendAll(e.tx, streamed); err != nil {
			return err
		}
		inactive = e.session.Lifecycle != store.LifecycleActive
		if err := e.cancelPermissions(open); err != nil {
			return err
		}
		return e.finish(t.id, kind, payload)
	})
	if inactive {
		c.manager.spawn(c.release)
	}
	return err
}

func (c *conversation) cancel(ctx context.Context, requestID string, change func(*editor)) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		change(e)
		if len(c.permissions) == 0 {
			return nil
		}
		e.session.Status = c.runningStatus()
		return e.cancelPermissions(c.permissions)
	})
	if err != nil || !applied {
		return false, err
	}
	c.takePermissions()
	if t := c.turn; t != nil && !t.cancelled {
		t.cancelled = true
		t.stop()
		c.manager.spawn(func() { c.deliverCancel(t) })
		c.manager.spawn(func() { c.enforceCancel(t) })
	}
	return true, nil
}

func (c *conversation) deliverCancel(t *turn) {
	select {
	case <-t.sent:
	case <-t.done:
		return
	}
	if err := t.link.agent.notify("session/cancel", map[string]string{"sessionId": t.link.acpSessionID}); err != nil {
		slog.Warn("cancel could not be delivered", "session", c.id, "error", err)
	}
}

func (c *conversation) enforceCancel(t *turn) {
	select {
	case <-t.done:
		return
	case <-c.manager.ctx.Done():
		return
	case <-time.After(c.manager.cancelGrace):
	}
	c.mu.Lock()
	l := t.link
	if l != nil && c.turn == t && c.link == l {
		c.link = nil
	}
	c.mu.Unlock()
	if l != nil {
		l.agent.stop()
	}
}

func (c *conversation) runningStatus() store.Status {
	if c.turn == nil {
		return store.StatusIdle
	}
	return store.StatusWorking
}

func (c *conversation) takePermissions() map[string]permission {
	open := maps.Clone(c.permissions)
	clear(c.permissions)
	for _, p := range open {
		c.reply(p, cancelledOutcome)
	}
	return open
}

func (c *conversation) reply(p permission, result outcome) {
	c.manager.spawn(func() {
		if err := p.conn.respond(p.rpcID, map[string]outcome{"outcome": result}); err != nil {
			slog.Warn("permission response could not be delivered", "session", c.id, "error", err)
		}
	})
}

func (e *editor) cancelPermissions(open map[string]permission) error {
	for id, p := range open {
		if err := e.resolvePermission(id, p.turnID, cancelledOutcome); err != nil {
			return err
		}
	}
	return nil
}

func (e *editor) resolvePermission(id, turnID string, result outcome) error {
	return e.append(store.PermissionResolved, turnID, "", map[string]any{"permissionId": id, "outcome": result})
}

func (c *conversation) respond(ctx context.Context, requestID, permissionID, optionID string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	selected := outcome{Outcome: "selected", OptionID: optionID}
	p, open := c.permissions[permissionID]
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		if !open {
			return fmt.Errorf("%w: permission request is not open", ErrInvalid)
		}
		if !p.options[optionID] {
			return fmt.Errorf("%w: unknown permission option %q", ErrInvalid, optionID)
		}
		if len(c.permissions) == 1 {
			e.session.Status = c.runningStatus()
		}
		return e.append(store.PermissionResolved, p.turnID, "", map[string]any{
			"permissionId": permissionID, "outcome": selected, "status": e.session.Status,
		})
	})
	if err != nil || !applied {
		return err
	}
	delete(c.permissions, permissionID)
	c.reply(p, selected)
	return nil
}

func (c *conversation) choose(ctx context.Context, requestID string, change func(*SessionConfig) error) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		if err := change(&e.config); err != nil {
			return err
		}
		return e.configUpdated(nil)
	})
	if err != nil || !applied {
		return err
	}
	c.choosing++
	c.manager.spawn(c.reconfigure)
	return nil
}

func (c *conversation) reconfigure() {
	defer c.chosen()
	if c.acquire(c.manager.ctx) != nil {
		return
	}
	defer c.yield()
	ctx, cancel := context.WithTimeout(c.manager.ctx, startTimeout)
	defer cancel()
	var err error
	if l := c.connected(); l != nil {
		err = c.applySelections(ctx, l)
	} else {
		err = c.projectSelections(ctx)
	}
	if err != nil && c.manager.ctx.Err() == nil {
		slog.Warn("session settings could not be applied", "session", c.id, "error", err)
	}
}

func (c *conversation) settings(ctx context.Context) (session store.Session, cfg SessionConfig, err error) {
	if session, err = c.manager.Store.Session(ctx, c.id); err != nil {
		return session, cfg, err
	}
	err = json.Unmarshal(session.Config, &cfg)
	return session, cfg, err
}

func (c *conversation) projectSelections(ctx context.Context) error {
	session, cfg, err := c.settings(ctx)
	if err != nil {
		return err
	}
	p, ok := c.manager.probes[session.Target]
	if !ok {
		return nil
	}
	projected, err := p.project(ctx, cfg.Selections)
	if err != nil {
		return err
	}
	return c.record(func(e *editor) error {
		if !maps.EqualFunc(e.config.Selections, cfg.Selections, func(a, b json.RawMessage) bool { return scalar(a) == scalar(b) }) {
			return nil
		}
		e.config.project(projected)
		e.config.pruneUnoffered()
		return e.configUpdated(nil)
	})
}

func (c *conversation) applySelections(ctx context.Context, l *link) error {
	for {
		rejected, err := l.synchronize(ctx)
		if rejected == nil {
			return err
		}
		if err := c.record(func(e *editor) error {
			e.config.discard(*rejected)
			return e.configUpdated(err)
		}); err != nil {
			return err
		}
	}
}

func (c *conversation) chosen() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.choosing--
}

func (c *conversation) acquire(ctx context.Context) error {
	select {
	case c.starting <- struct{}{}:
		return nil
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}

func (c *conversation) yield() { <-c.starting }

func (c *conversation) connected() *link {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.link == nil || !c.link.agent.alive() {
		return nil
	}
	return c.link
}

func (c *conversation) attach(l *link) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.link = l
}

func (c *conversation) warm() {
	_, err := c.connect(c.manager.ctx)
	if err == nil || c.manager.ctx.Err() != nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.turn != nil {
		return
	}
	if err := c.record(func(e *editor) error {
		e.session.Status = store.StatusFailed
		e.session.Unread = true
		e.touch()
		e.announce(map[string]any{"error": err.Error()})
		return nil
	}); err != nil {
		slog.Error("start failure could not be recorded", "session", c.id, "error", err)
	}
}

func (c *conversation) release() {
	if c.acquire(c.manager.ctx) != nil {
		return
	}
	defer c.yield()
	c.mu.Lock()
	l := c.link
	if c.turn != nil {
		l = nil
	} else {
		c.link = nil
	}
	c.abandon()
	c.mu.Unlock()
	if l != nil {
		l.agent.stop()
	}
}

func (c *conversation) shutdown() {
	c.starting <- struct{}{}
	c.mu.Lock()
	c.abandon()
	l := c.link
	c.mu.Unlock()
	if l != nil {
		l.agent.stop()
	}
}

func (c *conversation) connect(ctx context.Context) (*link, error) {
	ctx, cancel := context.WithTimeoutCause(ctx, startTimeout, errors.New("agent did not start in time"))
	defer cancel()
	if err := c.acquire(ctx); err != nil {
		return nil, err
	}
	defer c.yield()
	if l := c.connected(); l != nil {
		return l, nil
	}

	c.mu.Lock()
	c.choosing++
	c.mu.Unlock()
	defer c.chosen()
	l, err := c.establish(ctx)
	if err != nil {
		return nil, err
	}
	if err := c.applySelections(ctx, l); err != nil {
		c.attach(nil)
		l.agent.stop()
		return nil, fmt.Errorf("apply session settings: %w", err)
	}
	return l, nil
}
