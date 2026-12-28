package acp

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/shuymn/chaldea/internal/store"
)

var (
	errSuperseded = errors.New("agent session was replaced")
	errAborted    = errors.New("agent start was stopped")
)

type boot struct {
	ctx   context.Context
	abort context.CancelCauseFunc
	done  chan struct{}
	link  *link
	err   error
}

type turn struct {
	id        string
	prompt    store.Prompt
	handoff   *handoff
	answers   *request
	startedAt time.Time
	ctx       context.Context
	stop      context.CancelFunc
	sent      chan struct{}
	done      chan struct{}
	link      *link
	delivered bool
	refused   bool
	cancelled bool
	tools     toolLog

	wasDelivered bool
	undelivered  *store.Prompt
	sinceSeq     int64
	notifiedSeq  int64
	interrupted  []interruptedSubagent

	steered    int
	superseded bool

	active     bool
	answered   bool
	inflight   int
	steers     []*steer
	stopReason string
	err        error
	failed     bool
}

type conversation struct {
	manager  *Manager
	id       string
	starting chan struct{}
	running  atomic.Bool

	mu          sync.Mutex
	link        *link
	boot        *boot
	choosing    int
	turn        *turn
	undelivered store.Prompt
	requests    map[string]request
	live        liveBuffer

	owner    *link
	messages map[string]bool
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

func (c *conversation) run(t *turn) {
	if err := c.exchange(t); err != nil {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.end(t, err)
	}
}

func (c *conversation) exchange(t *turn) error {
	if t.answers != nil {
		t.answers.answer(cancelledOutcome)
	}
	l, err := c.connect(t.ctx)
	if err != nil {
		return err
	}
	c.mu.Lock()
	if t.cancelled {
		c.mu.Unlock()
		return context.Canceled
	}
	if err := c.briefPending(t); err != nil {
		c.mu.Unlock()
		return err
	}
	carried := c.undelivered
	t.link, t.delivered, t.inflight, c.undelivered = l, true, 1, store.Prompt{}
	c.mu.Unlock()

	var reply *reply
	content, refusal := l.contentOf(c.manager.ctx, t.preface(), carried.Then(t.request(l.agent.capabilities.PromptCapabilities.Image)))
	if err = refusal; err == nil {
		l.agent.dispatching(func() { reply, err = l.prompt(content) })
	}
	if err != nil {
		_, carriedRefusal := l.contentOf(c.manager.ctx, "", carried)
		c.mu.Lock()
		t.delivered, t.refused = false, refusal != nil
		if (t.superseded || !t.cancelled) && (carriedRefusal == nil || c.manager.ctx.Err() != nil) {
			c.undelivered = carried
		}
		c.mu.Unlock()
	}
	close(t.sent)
	if err == nil {
		err = reply.wait(c.manager.ctx)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err == nil {
		t.stopReason = reply.stopReason
	}
	t.err = cmp.Or(t.err, err)
	c.settle(t)
	return nil
}

func (c *conversation) settle(t *turn) {
	if t.inflight--; t.inflight == 0 {
		c.end(t, t.err)
	}
}

func (c *conversation) end(t *turn, err error) {
	switch {
	case err == nil:
		err = c.complete(t, t.stopReason)
	case t.cancelled:
		err = c.complete(t, "cancelled")
	case errors.Is(context.Cause(c.manager.ctx), errStopped):
		err = c.suspend(t)
	default:
		err = c.finish(t, store.TurnFailed, map[string]any{"error": err.Error()})
	}
	if err != nil {
		slog.Error("turn result could not be recorded", "session", c.id, "error", err)
	}
}

func (c *conversation) complete(t *turn, stopReason string) error {
	return c.finish(t, store.TurnCompleted, map[string]any{"stopReason": stopReason})
}

func (c *conversation) finish(t *turn, kind store.Kind, payload map[string]any) error {
	if c.turn != t {
		return nil
	}
	c.turn = nil
	t.failed = kind == store.TurnFailed
	c.running.Store(t.failed && !t.cancelled && errors.Is(context.Cause(c.manager.ctx), errStopped))
	t.stop()
	close(t.done)
	payload["durationMs"] = time.Since(t.startedAt).Milliseconds()
	payload["tools"] = t.tools.counts()
	payload["lastToolTitle"] = t.tools.lastTitle
	open := maps.Clone(c.requests)
	if kind == store.TurnCompleted && !t.cancelled {
		maps.DeleteFunc(open, func(_ string, r request) bool { return r.async && c.attached(r.link) })
	}
	c.withdraw(open)
	streamed := c.live.all(c.id, t.id)
	c.live = liveBuffer{}
	remaining := c.status()
	status := remaining
	if t.failed {
		status = store.StatusFailed
	}
	if !t.delivered && !t.wasDelivered && !t.refused && (t.superseded || len(c.undelivered.Parts) > 0) {
		c.undelivered = c.undelivered.Then(t.prompt)
	}
	var next continuation
	err := c.record(func(e *editor) error {
		if err := appendAll(e.tx, streamed); err != nil {
			return err
		}
		if err := e.land(t.id, t.delivering()); err != nil {
			return err
		}
		if err := e.requeue(t, items(t.withheld())...); err != nil {
			return err
		}
		if t.compactedSilently(kind) {
			if err := e.append(store.CompactionUpdated, t.id, "", map[string]string{
				"sessionUpdate": "compaction_update", "compactionId": "turn-" + t.id, "status": "completed",
			}); err != nil {
				return err
			}
		}
		e.session.Status = remaining
		if err := e.cancelRequests(open); err != nil {
			return err
		}
		if t.handoff != nil && !t.delivered {
			t.handoff.restore(e)
		}
		if err := e.finish(t.id, kind, status, payload); err != nil || kind != store.TurnCompleted || e.session.Lifecycle == store.LifecycleArchived {
			return err
		}
		var err error
		next, err = c.drain(e)
		return err
	})
	if err != nil {
		return err
	}
	t.steers = nil
	c.proceed(next)
	c.vacate()
	return nil
}

func (t *turn) compactedSilently(kind store.Kind) bool {
	return kind == store.TurnCompleted && !t.cancelled && t.stopReason == endTurn && !t.answered && !t.wasDelivered && compacts(t.prompt)
}

func (c *conversation) vacate() {
	if c.vacatable() {
		c.manager.spawn(c.release)
	}
}

func (c *conversation) vacatable() bool {
	if c.turn != nil || len(c.requests) > 0 {
		return false
	}
	session, err := c.manager.Store.Session(context.Background(), c.id)
	if err != nil {
		slog.Error("the session could not be read", "session", c.id, "error", err)
		return false
	}
	return session.Lifecycle != store.LifecycleActive
}

func (c *conversation) setLifecycle(ctx context.Context, requestID string, lifecycle store.Lifecycle) error {
	if lifecycle == store.LifecycleArchived {
		_, err := c.cancel(ctx, requestID, func(e *editor) error {
			e.session.Lifecycle = lifecycle
			e.announce(nil)
			return e.tx.ReplaceQueue(e.session.ID, nil)
		})
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	idle := c.turn == nil && lifecycle == store.LifecycleSettled
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		e.session.Lifecycle = lifecycle
		e.announce(nil)
		if idle {
			return c.dismissRequests(e)
		}
		return nil
	})
	if err != nil || !applied {
		return err
	}
	if idle {
		c.takeRequests()
		c.abort(errAborted)
	}
	c.vacate()
	return nil
}

func (c *conversation) cancel(ctx context.Context, requestID string, change func(*editor) error) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.landSteers(); err != nil {
		return false, err
	}
	var native store.Session
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		if t := c.turn; t != nil {
			if err := e.requeue(t, items(t.withheld())...); err != nil {
				return err
			}
		}
		if err := change(e); err != nil {
			return err
		}
		if e.session.ReadOnly {
			native = e.session
		}
		return c.dismissRequests(e)
	})
	if err != nil || !applied {
		return false, err
	}
	if native.ID != "" {
		c.stopNative(native)
		return true, nil
	}
	c.undelivered = store.Prompt{}
	if t := c.turn; t != nil {
		t.steers = nil
		t.steered, t.superseded = 0, false
		if !t.delivered {
			c.abort(errAborted)
		}
	}
	c.halt()
	c.vacate()
	return true, nil
}

func (c *conversation) dismissRequests(e *editor) error {
	if len(c.requests) == 0 {
		return nil
	}
	e.session.Status = c.status(slices.Collect(maps.Keys(c.requests))...)
	return e.cancelRequests(c.requests)
}

func (c *conversation) halt() {
	c.takeRequests()
	if t := c.turn; t != nil && !t.cancelled {
		t.cancelled = true
		t.stop()
		if t.link != nil {
			t.link.abortTools()
			t.link.dismissChildren()
		}
		c.manager.spawn(func() { c.deliverCancel(t) })
		c.manager.spawn(func() { c.enforceCancel(t) })
	}
	c.manager.spawn(func() { c.manager.cancelSubagents(c.id) })
}

func (c *conversation) deliverCancel(t *turn) {
	select {
	case <-t.sent:
	case <-t.done:
		return
	}
	t.link.agent.dispatching(func() {
		c.mu.Lock()
		running := c.turn == t
		c.mu.Unlock()
		if !running {
			return
		}
		if err := t.link.cancelSession(t.link.acpSessionID); err != nil {
			slog.Warn("cancel could not be delivered", "session", c.id, "error", err)
		}
	})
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
		l.stop()
	}
}

func (c *conversation) choose(ctx context.Context, requestID string, change func(*SessionConfig, catalogs) error) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		if err := e.writable(); err != nil {
			return err
		}
		if err := change(&e.config, c.catalogs(e)); err != nil {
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

func (c *conversation) catalogs(e *editor) catalogs {
	offers := catalogs{&e.config}
	if c.liveLink() != nil {
		return offers
	}
	if baseline, ok := c.manager.cached(targetKey{e.session.Host, e.session.Target}, baselineKey); ok {
		offers = append(offers, &SessionConfig{ConfigOptions: baseline.ConfigOptions, Modes: baseline.Modes})
	}
	return offers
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
	p, err := c.manager.probe(targetKey{session.Host, session.Target})
	if err != nil {
		return err
	}
	projected, err := p.project(ctx, cfg.Selections)
	if err != nil {
		return err
	}
	return c.record(func(e *editor) error {
		if e.session.Target != session.Target || e.config.SelectedModeID != cfg.SelectedModeID ||
			!maps.EqualFunc(e.config.Selections, cfg.Selections, func(a, b json.RawMessage) bool { return scalar(a) == scalar(b) }) {
			return nil
		}
		e.config.project(projected)
		if e.config.SelectedModeID != "" && e.config.offersMode(e.config.SelectedModeID) {
			e.config.enterMode(e.config.SelectedModeID)
		}
		e.config.pruneUnoffered()
		return e.configUpdated(nil)
	})
}

func (c *conversation) applySelections(ctx context.Context, l *link) error {
	attempted := map[selectionKey]bool{}
	for {
		rejected, err := l.synchronize(ctx, attempted)
		if rejected != nil {
			if err := c.discard(l, *rejected, err); err != nil {
				return err
			}
			delete(attempted, rejected.key())
			continue
		}
		if err != nil {
			return err
		}
		done, err := c.finishSelections(l, attempted)
		if done || err != nil {
			return err
		}
	}
}

func (c *conversation) finishSelections(l *link, attempted map[selectionKey]bool) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.link != l {
		return false, errSuperseded
	}
	more := false
	err := c.record(func(e *editor) error {
		if _, outstanding := e.config.next(attempted); outstanding {
			more = true
			return nil
		}
		if !e.config.pruneUnoffered() {
			return nil
		}
		return e.configUpdated(nil)
	})
	return !more, err
}

func (c *conversation) discard(l *link, rejected selection, reason error) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.link != l {
		return errSuperseded
	}
	return c.record(func(e *editor) error {
		e.config.discard(rejected)
		return e.configUpdated(reason)
	})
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
	return c.liveLink()
}

func (c *conversation) liveLink() *link {
	if c.link == nil || !c.link.agent.alive() {
		return nil
	}
	return c.link
}

func (c *conversation) warm() {
	_, err := c.connect(c.manager.ctx)
	if err == nil || errors.Is(err, errAborted) || c.manager.ctx.Err() != nil {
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
	var l *link
	if c.vacatable() {
		l, c.link = c.link, nil
		c.abandon()
	}
	c.mu.Unlock()
	if l != nil {
		l.close()
	}
}

func (c *conversation) shutdown() {
	c.starting <- struct{}{}
	c.mu.Lock()
	c.abandon()
	l := c.link
	c.mu.Unlock()
	if l != nil {
		l.close()
	}
}

func (c *conversation) connect(ctx context.Context) (*link, error) {
	for {
		b := c.booting()
		select {
		case <-b.done:
		case <-ctx.Done():
			return nil, context.Cause(ctx)
		}
		if !errors.Is(b.err, errSuperseded) {
			return b.link, b.err
		}
	}
}

func (c *conversation) booting() *boot {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.boot != nil {
		return c.boot
	}
	b := &boot{done: make(chan struct{})}
	b.ctx, b.abort = context.WithCancelCause(c.manager.ctx)
	if c.manager.spawn(func() { c.start(b) }) {
		c.boot = b
	} else {
		b.finish(nil, errStopped)
	}
	return b
}

func (c *conversation) attempt(ctx context.Context) (*link, error) {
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
	if err == nil {
		if err = c.applySelections(ctx, l); err != nil {
			err = fmt.Errorf("apply session settings: %w", err)
			c.relinquish(l)
			l.stop()
		}
	}
	return l, err
}

func (c *conversation) start(b *boot) {
	l, err := c.attempt(b.ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err != nil && b.ctx.Err() != nil {
		l, err = nil, context.Cause(b.ctx)
	}
	b.finish(l, err)
	if c.boot == b {
		c.boot = nil
	}
}

func (b *boot) finish(l *link, err error) {
	b.link, b.err = l, err
	b.abort(nil)
	close(b.done)
}

func (c *conversation) abort(cause error) {
	if c.boot != nil {
		c.boot.abort(cause)
		c.boot = nil
	}
}

func (c *conversation) relinquish(l *link) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.link == l {
		c.link = nil
	}
}

func (c *conversation) detach() {
	c.abort(errSuperseded)
	c.takeRequests()
	l := c.link
	c.link = nil
	if l != nil && !c.manager.spawn(l.close) {
		l.stop()
	}
}
