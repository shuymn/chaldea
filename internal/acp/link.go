package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	forkMethod   = "session/fork"
	resumeMethod = "session/resume"
	loadMethod   = "session/load"
)

var (
	errUnreadableSetting = errors.New("agent returned an unreadable setting")

	sessionUUID = regexp.MustCompile(`^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$`)
)

type link struct {
	conversation *conversation
	agent        *agent
	acpSessionID string
	restoring    bool

	target       string
	remote       bool
	token        string
	port         int
	trustedCalls map[string]bool
	planCalls    map[string]bool

	childMu  sync.Mutex
	children map[string]*conversation
	opening  atomic.Bool
}

func (l *link) stop() {
	l.revokeTools()
	l.agent.stop()
}

func (l *link) close() {
	l.revokeTools()
	if bool(l.agent.capabilities.SessionCapabilities.Close) && l.acpSessionID != "" && l.agent.alive() {
		l.agent.farewell("session/close", l.acpSessionID)
	}
	l.agent.stop()
}

func (l *link) revokeTools() {
	if l.token != "" {
		l.conversation.manager.Tools.Revoke(l.token)
	}
}

func (l *link) abortTools() {
	if l.token != "" {
		l.conversation.manager.Tools.AbortTurn(l.token)
	}
}

func (c *conversation) establish(ctx context.Context) (*link, error) {
	session, err := c.manager.Store.Session(ctx, c.id)
	if err != nil {
		return nil, err
	}
	l, err := c.launch(ctx, session)
	if err != nil {
		return nil, err
	}
	if method, reopen := c.reopening(ctx, l, session); method != "" {
		reopenErr := reopen()
		if reopenErr == nil {
			return l, nil
		}
		slog.Warn("agent session could not be reopened", "session", c.id, "method", method, "error", reopenErr)
		c.relinquish(l)
		if ctx.Err() != nil {
			l.stop()
			return nil, context.Cause(ctx)
		}
		if !l.agent.alive() {
			l.stop()
			if l, err = c.launch(ctx, session); err != nil {
				return nil, err
			}
		}
	}
	if err := l.open(ctx, session, ""); err != nil {
		c.relinquish(l)
		l.stop()
		return nil, fmt.Errorf("open agent session: %w", err)
	}
	return l, nil
}

func (c *conversation) reopening(ctx context.Context, l *link, session store.Session) (method string, reopen func() error) {
	if session.ACPSessionID != "" {
		method = l.agent.capabilities.restoration()
		return method, func() error { return l.restore(ctx, method, session) }
	}
	if session.PendingHandoffSession == "" || !l.agent.capabilities.SessionCapabilities.Fork {
		return "", nil
	}
	origin, err := c.manager.Store.Session(ctx, session.PendingHandoffSession)
	if err != nil || !forkable(origin, session) || c.manager.busy(origin.ID) {
		return "", nil
	}
	return forkMethod, func() error { return l.open(ctx, session, origin.ACPSessionID) }
}

func forkable(origin, session store.Session) bool {
	return origin.Host == session.Host && origin.Target == session.Target && origin.Cwd == session.Cwd && origin.ACPSessionID != ""
}

func (c *conversation) launch(ctx context.Context, session store.Session) (*link, error) {
	target, err := c.manager.target(session.Host, session.Target)
	if err != nil {
		return nil, err
	}
	host, err := c.manager.Runner.Host(ctx, session.Host)
	if err != nil {
		return nil, err
	}
	process := hostrunner.Process{SessionID: session.ID, Cwd: session.Cwd, Target: target}
	if c.manager.Tools != nil {
		process.MCPPort = c.manager.Tools.Port()
	}
	cmd, err := host.Agent(process)
	if err != nil {
		return nil, err
	}
	l := &link{
		conversation: c, target: session.Target, remote: session.Host != store.LocalHost.ID,
		trustedCalls: map[string]bool{}, planCalls: map[string]bool{}, children: map[string]*conversation{},
	}
	a, err := startAgent(ctx, cmd, l)
	if err != nil {
		return nil, err
	}
	l.agent = a
	c.manager.spawn(func() {
		<-a.closed
		l.lost()
	})
	return l, nil
}

func (c capabilities) restoration() string {
	switch {
	case bool(c.SessionCapabilities.Resume):
		return resumeMethod
	case c.LoadSession:
		return loadMethod
	default:
		return ""
	}
}

func (l *link) toolServer(ctx context.Context) json.RawMessage {
	m := l.conversation.manager
	if m.Tools == nil || !l.agent.capabilities.MCPCapabilities.HTTP {
		return nil
	}
	if l.port == 0 {
		l.port = m.Tools.Port()
		if l.remote {
			forwarded, ok := l.agent.forwardedPort(ctx)
			if !ok {
				l.port = 0
				slog.Warn("the host did not forward the chaldea tools", "session", l.conversation.id)
				return nil
			}
			l.port = forwarded
		}
		l.conversation.mu.Lock()
		l.token = m.Tools.Register(l.conversation.id)
		l.conversation.mu.Unlock()
	}
	entry, err := json.Marshal(map[string]any{
		"type": "http", "name": config.MCPServerName, "url": fmt.Sprintf("http://127.0.0.1:%d/mcp", l.port),
		"headers": []map[string]string{{"name": "Authorization", "value": "Bearer " + l.token}},
	})
	if err != nil {
		slog.Error("the chaldea tools could not be described", "error", err)
		return nil
	}
	return entry
}

func (l *link) sessionParams(ctx context.Context, session store.Session) (map[string]any, error) {
	servers := l.conversation.manager.MCPServers
	entry := l.toolServer(ctx)
	if entry != nil {
		servers = append(slices.Clone(servers), entry)
	}
	params, err := l.agent.capabilities.sessionParams(session.Cwd, session.AdditionalDirectories, servers)
	if err == nil && entry != nil {
		l.agent.capabilities.introduceTools(params)
	}
	return params, err
}

func (l *link) open(ctx context.Context, session store.Session, originID string) error {
	c := l.conversation
	params, err := l.sessionParams(ctx, session)
	if err != nil {
		return err
	}
	method, forked := "session/new", originID != ""
	if forked {
		method, params["sessionId"] = forkMethod, originID
	}
	return l.agent.call(ctx, method, params, func(raw json.RawMessage) error {
		result, err := decodeOpenedSession(raw)
		if err != nil {
			return err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		l.opening.Store(false)
		l.acpSessionID, l.restoring = result.SessionID, false
		c.link = l
		offered := l.agent.opened(result.projection)
		if !forked {
			if err := c.manager.rememberBaseline(targetKey{session.Host, session.Target}, offered); err != nil {
				return err
			}
		}
		return c.record(func(e *editor) error {
			if !forked && e.session.ACPSessionID != "" && e.session.PendingHandoffFrom == "" {
				e.awaitBriefing(briefingSource{target: e.session.Target, model: c.manager.modelOf(e.session, e.config)})
			}
			if !forked {
				e.config.ConfigOptions, e.config.Modes = []json.RawMessage{}, nil
			}
			e.config.Usage = nil
			l.agent.project(&e.config, offered)
			e.session.ACPSessionID = result.SessionID
			e.announce(nil)
			if !forked {
				return nil
			}
			recorded := c.handoffFrom(e, e.pendingBriefing())
			recorded.Forked = true
			e.awaitBriefing(briefingSource{})
			return e.append(store.HandoffRecorded, c.turnID(), "", recorded)
		})
	})
}

func (l *link) restore(ctx context.Context, method string, session store.Session) error {
	c := l.conversation
	params, err := l.sessionParams(ctx, session)
	if err != nil {
		return err
	}
	c.mu.Lock()
	if ctx.Err() != nil {
		c.mu.Unlock()
		return context.Cause(ctx)
	}
	l.opening.Store(true)
	l.acpSessionID, l.restoring = session.ACPSessionID, method == loadMethod
	c.link = l
	c.mu.Unlock()
	params["sessionId"] = session.ACPSessionID
	return l.agent.call(ctx, method, params, func(raw json.RawMessage) error {
		var result projection
		if err := json.Unmarshal(raw, &result); err != nil {
			return err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.link != l {
			return errSuperseded
		}
		l.opening.Store(false)
		l.restoring = false
		return l.reproject(c, l.agent.opened(result))
	})
}

func (l *link) reproject(c *conversation, update projection, adopted ...string) error {
	return c.record(func(e *editor) error {
		l.agent.project(&e.config, update)
		if len(adopted) > 0 || c.choosing == 0 {
			e.config.adopt(adopted...)
		}
		if c.choosing == 0 {
			e.config.pruneUnoffered()
		}
		return e.configUpdated(nil)
	})
}

func (l *link) enterMode(c *conversation, modeID string) error {
	return c.record(func(e *editor) error {
		l.agent.enterMode(&e.config, modeID)
		if c.choosing == 0 {
			e.config.adopt()
		}
		return e.configUpdated(nil)
	})
}

func (l *link) synchronize(ctx context.Context, attempted map[selectionKey]bool) (*selection, error) {
	for {
		_, cfg, err := l.conversation.settings(ctx)
		if err != nil {
			return nil, err
		}
		wanted, ok := cfg.next(attempted)
		if !ok {
			return nil, nil
		}
		attempted[wanted.key()] = true
		sent, err := l.agent.onWire(&cfg, wanted)
		if err != nil {
			return nil, err
		}
		method, params := sent.request(l.acpSessionID)
		if err := l.agent.call(ctx, method, params, func(raw json.RawMessage) error {
			return l.selected(wanted, raw)
		}); refused(err) {
			return &wanted, err
		} else if err != nil {
			return nil, err
		}
	}
}

func refused(err error) bool {
	var answered *rpcError
	return errors.As(err, &answered) || errors.Is(err, errUnreadableSetting)
}

func (l *link) selected(s selection, raw json.RawMessage) error {
	c := l.conversation
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.link != l {
		return errSuperseded
	}
	if s.configID == modeSelection {
		return l.enterMode(c, s.modeID)
	}
	var result projection
	if err := json.Unmarshal(raw, &result); err != nil {
		return fmt.Errorf("%w: %w", errUnreadableSetting, err)
	}
	return l.reproject(c, projection{ConfigOptions: result.ConfigOptions}, s.configID)
}

func (l *link) lost() {
	l.orphan()
	c := l.conversation
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.link != l {
		return
	}
	c.link = nil
	c.abandon()
	if c.turn != nil {
		return
	}
	if err := c.retract(c.requestsOf(l)); err != nil {
		slog.Error("lost requests could not be recorded", "session", c.id, "error", err)
	}
}

func (l *link) recipient(acpSessionID string) *conversation {
	c := l.conversation
	c.mu.Lock()
	root := c.link == l && acpSessionID == l.acpSessionID
	c.mu.Unlock()
	if root {
		return c
	}
	return l.child(acpSessionID)
}

func (c *conversation) attached(l *link) bool {
	stopped := c.turn == nil && c.manager.ctx.Err() != nil
	return !stopped && (c.link == l || c.owner == l)
}

func (l *link) notification(method string, params json.RawMessage) error {
	switch method {
	case "$/cancel_request":
		return l.withdrawRequest(params)
	case "session/update":
	default:
		return nil
	}
	var envelope struct {
		SessionID string          `json:"sessionId"`
		Update    json.RawMessage `json:"update"`
	}
	var kind struct {
		SessionUpdate string `json:"sessionUpdate"`
	}
	err := json.Unmarshal(params, &envelope)
	if err == nil {
		err = json.Unmarshal(envelope.Update, &kind)
	}
	if err != nil {
		slog.Warn("agent sent a malformed session update", "session", l.conversation.id, "error", err)
		return nil
	}
	c := l.recipient(envelope.SessionID)
	if c == nil {
		return nil
	}
	switch kind.SessionUpdate {
	case "subagent_update":
		return l.updateSubagent(envelope.Update)
	case "session_message":
		return l.deliverMessage(envelope.SessionID, envelope.Update)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.attached(l) {
		return nil
	}
	return l.update(c, envelope.Update)
}

func (l *link) silent(c *conversation) bool {
	if c == l.conversation {
		return l.restoring
	}
	return l.opening.Load()
}

func (l *link) update(c *conversation, raw json.RawMessage) error {
	var update struct {
		SessionUpdate string `json:"sessionUpdate"`
		CurrentModeID string `json:"currentModeId"`
		toolCall
		projection
		Usage
	}
	if err := json.Unmarshal(raw, &update); err != nil {
		slog.Warn("agent sent a malformed session update", "session", c.id, "error", err)
		return nil
	}
	root := c == l.conversation
	switch update.SessionUpdate {
	case "compaction_update", "compaction_summary_chunk":
		l.answered(c)
	case "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan", "plan_update", "plan_removed":
		l.answered(c)
		if root && !l.forwarded(update.ID) {
			c.active()
		}
	}
	switch update.SessionUpdate {
	case "agent_message_chunk":
		return l.streamChunk(c, store.AgentMessage, raw)
	case "agent_thought_chunk":
		return l.streamChunk(c, store.AgentThought, raw)
	case "tool_call", "tool_call_update":
		if l.silent(c) {
			return nil
		}
		return l.tool(c, update.SessionUpdate, update.toolCall, raw)
	case "plan", "plan_update", "plan_removed":
		return l.transcribe(c, store.PlanUpdated, raw)
	case "compaction_update", "compaction_summary_chunk":
		return l.transcribe(c, store.CompactionUpdated, raw)
	case "notice":
		if strings.TrimSpace(update.Title) == "" {
			slog.Warn("agent sent a notice without a title", "session", c.id)
			return nil
		}
		return l.transcribe(c, store.NoticeReceived, raw)
	case "config_option_update":
		return l.reproject(c, projection{ConfigOptions: update.ConfigOptions})
	case "current_mode_update":
		return l.enterMode(c, update.CurrentModeID)
	case "session_info_update":
		return c.record(func(e *editor) error {
			if update.Title != "" && update.Title != e.session.Title && !e.session.TitleLocked {
				e.session.Title = update.Title
				e.announce(nil)
			}
			return nil
		})
	case "usage_update":
		if root && l.agent.capabilities.antigravity() {
			if err := c.landSteers(); err != nil {
				return err
			}
		}
		if update.Size <= 0 {
			return nil
		}
		return c.record(func(e *editor) error {
			e.config.Usage = &update.Usage
			return e.append(store.UsageUpdated, c.turnID(), "", raw)
		})
	default:
		return nil
	}
}

func (l *link) answered(c *conversation) {
	if c.turn != nil && !l.silent(c) {
		c.turn.answered = true
	}
}

func (l *link) forwarded(toolCallID string) bool {
	owner, _, found := strings.Cut(toolCallID, ":")
	return found && owner != l.acpSessionID && sessionUUID.MatchString(owner)
}

func (l *link) tool(c *conversation, sessionUpdate string, call toolCall, raw json.RawMessage) error {
	kind := store.ToolUpdate
	if sessionUpdate == "tool_call" {
		kind = store.ToolCall
	}
	if c == l.conversation && l.agent.capabilities.antigravity() && !l.forwarded(call.ID) {
		if shown, known := l.planCalls[call.ID]; known || call.Title == planTitle {
			plan, complete := call.plan()
			l.planCalls[call.ID] = shown || complete
			if shown || !complete {
				return nil
			}
			return l.transcribe(c, store.PlanUpdated, plan)
		}
	}
	if kind == store.ToolCall || call.identified() {
		l.trustedCalls[call.ID] = call.callsTrustedTool(l.target)
	}
	if c.turn != nil {
		c.turn.tools.observe(call.ID, call.Kind, call.Title, call.Status)
	}
	return c.tool(kind, call.ID, call.Title, raw)
}

func (c *conversation) turnID() string {
	if c.turn == nil {
		return ""
	}
	return c.turn.id
}

func (l *link) streamChunk(c *conversation, kind store.Kind, raw json.RawMessage) error {
	if l.silent(c) {
		return nil
	}
	var chunk struct {
		MessageID string `json:"messageId"`
		Content   struct {
			Text *string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(raw, &chunk); err != nil || chunk.Content.Text == nil {
		slog.Warn("agent sent a chunk without text", "session", c.id, "error", err)
		return nil
	}
	return c.stream(kind, chunk.MessageID, *chunk.Content.Text)
}

func (l *link) transcribe(c *conversation, kind store.Kind, payload json.RawMessage) error {
	if l.silent(c) {
		return nil
	}
	return c.commitAll(store.NewEvent{SessionID: c.id, TurnID: c.turnID(), Kind: kind, Payload: payload})
}

func (l *link) request(peer *conn, id json.RawMessage, method string, params json.RawMessage) error {
	var r request
	var err error
	switch method {
	case "session/request_permission":
		r, err = decodePermission(params)
	case "elicitation/create":
		r, err = decodeElicitation(params)
	default:
		return peer.reject(id, codeMethodNotFound, "method not found: "+method)
	}
	if err != nil {
		return peer.reject(id, codeInvalidParams, err.Error())
	}
	var envelope struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(params, &envelope); err != nil {
		return peer.reject(id, codeInvalidParams, err.Error())
	}
	c := l.recipient(envelope.SessionID)
	if c == nil {
		c = l.conversation
	}
	r.link, r.rpcID = l, string(id)
	r.answer = func(result outcome) {
		if err := peer.respond(id, r.encode(result)); err != nil {
			slog.Warn("response could not be delivered", "session", c.id, "error", err)
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.attached(l) {
		c.reply(r, cancelledOutcome)
		return nil
	}
	trusted := l.fullAccess() || l.token != "" && (r.call.callsTrustedTool(l.target) || l.trustedCalls[r.call.ID] && !r.call.identified())
	return c.open(r, trusted)
}

func (l *link) withdrawRequest(params json.RawMessage) error {
	var cancelled struct {
		RequestID json.RawMessage `json:"requestId"`
	}
	if err := json.Unmarshal(params, &cancelled); err != nil {
		slog.Warn("agent sent a malformed cancellation", "session", l.conversation.id, "error", err)
		return nil
	}
	for _, c := range append(l.family(), l.conversation) {
		c.mu.Lock()
		open := c.requestsOf(l)
		maps.DeleteFunc(open, func(_ string, r request) bool { return r.rpcID != string(cancelled.RequestID) })
		err := c.retract(open)
		if len(open) > 0 {
			c.vacate()
		}
		c.mu.Unlock()
		if err != nil {
			return err
		}
	}
	return nil
}
