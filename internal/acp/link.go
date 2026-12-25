package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/store"
)

var errUnreadableSetting = errors.New("agent returned an unreadable setting")

type link struct {
	conversation *conversation
	agent        *agent
	acpSessionID string
	restoring    bool
	epoch        int
}

func (c *conversation) establish(ctx context.Context, epoch int) (*link, error) {
	session, err := c.manager.Store.Session(ctx, c.id)
	if err != nil {
		return nil, err
	}
	l, err := c.launch(ctx, session, epoch)
	if err != nil {
		return nil, err
	}
	if session.ACPSessionID != "" && l.agent.capabilities.LoadSession {
		loadErr := l.load(ctx, session)
		if loadErr == nil {
			return l, nil
		}
		slog.Warn("agent session could not be loaded", "session", c.id, "error", loadErr)
		c.relinquish(l)
		if ctx.Err() != nil {
			l.agent.stop()
			return nil, context.Cause(ctx)
		}
		if !l.agent.alive() {
			l.agent.stop()
			if l, err = c.launch(ctx, session, epoch); err != nil {
				return nil, err
			}
		}
	}
	if err := l.open(ctx, session); err != nil {
		c.relinquish(l)
		l.agent.stop()
		return nil, fmt.Errorf("open agent session: %w", err)
	}
	return l, nil
}

func (c *conversation) launch(ctx context.Context, session store.Session, epoch int) (*link, error) {
	target, ok := c.manager.Options.Targets[session.Target]
	if !ok {
		return nil, fmt.Errorf("target %q is not configured", session.Target)
	}
	host, err := c.manager.Runner.Host(ctx, session.Host)
	if err != nil {
		return nil, err
	}
	cmd, err := host.Agent(hostrunner.Process{SessionID: session.ID, Cwd: session.Cwd, Target: target})
	if err != nil {
		return nil, err
	}
	l := &link{conversation: c, epoch: epoch}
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

func (l *link) open(ctx context.Context, session store.Session) error {
	c := l.conversation
	params, err := l.agent.capabilities.sessionParams(session.Cwd, session.AdditionalDirectories, c.manager.MCPServers)
	if err != nil {
		return err
	}
	return l.agent.call(ctx, "session/new", params, func(raw json.RawMessage) error {
		result, err := decodeOpenedSession(raw)
		if err != nil {
			return err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.epoch != l.epoch {
			return errSuperseded
		}
		l.acpSessionID, l.restoring = result.SessionID, false
		c.link = l
		if err := c.manager.rememberBaseline(targetKey{session.Host, session.Target}, result.projection); err != nil {
			return err
		}
		return c.record(func(e *editor) error {
			e.config.ConfigOptions, e.config.Modes, e.config.Usage = []json.RawMessage{}, nil, nil
			e.config.project(result.projection)
			e.announce(map[string]any{"contextReset": e.session.ACPSessionID != ""})
			e.session.ACPSessionID = result.SessionID
			return nil
		})
	})
}

func (l *link) load(ctx context.Context, session store.Session) error {
	c := l.conversation
	params, err := l.agent.capabilities.sessionParams(session.Cwd, session.AdditionalDirectories, c.manager.MCPServers)
	if err != nil {
		return err
	}
	c.mu.Lock()
	if c.epoch != l.epoch {
		c.mu.Unlock()
		return errSuperseded
	}
	l.acpSessionID, l.restoring = session.ACPSessionID, true
	c.link = l
	c.mu.Unlock()
	params["sessionId"] = session.ACPSessionID
	return l.agent.call(ctx, "session/load", params, func(raw json.RawMessage) error {
		var result projection
		if err := json.Unmarshal(raw, &result); err != nil {
			return err
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.link != l {
			return errSuperseded
		}
		l.restoring = false
		return l.reproject(result)
	})
}

func (l *link) reproject(update projection, adopted ...string) error {
	c := l.conversation
	return c.record(func(e *editor) error {
		e.config.project(update)
		if len(adopted) > 0 || c.choosing == 0 {
			e.config.adopt(adopted...)
		}
		e.config.pruneUnoffered()
		return e.configUpdated(nil)
	})
}

func (l *link) enterMode(modeID string) error {
	c := l.conversation
	return c.record(func(e *editor) error {
		if e.config.Modes == nil {
			e.config.Modes = &Modes{AvailableModes: json.RawMessage(`[]`)}
		}
		e.config.Modes.CurrentModeID = modeID
		if c.choosing == 0 {
			e.config.adopt()
		}
		return e.configUpdated(nil)
	})
}

func (l *link) synchronize(ctx context.Context) (*selection, error) {
	c := l.conversation
	attempted := map[string]bool{}
	for {
		_, cfg, err := c.settings(ctx)
		if err != nil {
			return nil, err
		}
		wanted, ok := cfg.next(attempted)
		if !ok {
			return nil, nil
		}
		attempted[wanted.configID] = true
		method, params := wanted.request(l.acpSessionID)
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
		return l.enterMode(s.modeID)
	}
	var result projection
	if err := json.Unmarshal(raw, &result); err != nil {
		return fmt.Errorf("%w: %w", errUnreadableSetting, err)
	}
	return l.reproject(projection{ConfigOptions: result.ConfigOptions}, s.configID)
}

func (l *link) lost() {
	c := l.conversation
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.link != l {
		return
	}
	c.link = nil
	c.abandon()
	open := c.requestsOf(l)
	if c.turn != nil || len(open) == 0 {
		return
	}
	c.withdraw(open)
	if err := c.record(func(e *editor) error {
		e.session.Status = c.status()
		return e.cancelRequests(open)
	}); err != nil {
		slog.Error("lost requests could not be recorded", "session", c.id, "error", err)
	}
}

func (l *link) notification(method string, params json.RawMessage) error {
	if method != "session/update" {
		return nil
	}
	var envelope struct {
		SessionID string          `json:"sessionId"`
		Update    json.RawMessage `json:"update"`
	}
	if err := json.Unmarshal(params, &envelope); err != nil {
		slog.Warn("agent sent a malformed session update", "session", l.conversation.id, "error", err)
		return nil
	}
	c := l.conversation
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.link != l || envelope.SessionID != l.acpSessionID {
		return nil
	}
	return l.update(envelope.Update)
}

func (l *link) update(raw json.RawMessage) error {
	var update struct {
		SessionUpdate string `json:"sessionUpdate"`
		ToolCallID    string `json:"toolCallId"`
		Kind          string `json:"kind"`
		Title         string `json:"title"`
		CurrentModeID string `json:"currentModeId"`
		projection
		Usage
	}
	if err := json.Unmarshal(raw, &update); err != nil {
		slog.Warn("agent sent a malformed session update", "session", l.conversation.id, "error", err)
		return nil
	}
	c := l.conversation
	switch update.SessionUpdate {
	case "agent_message_chunk":
		return l.streamChunk(store.AgentMessage, raw)
	case "agent_thought_chunk":
		return l.streamChunk(store.AgentThought, raw)
	case "tool_call", "tool_call_update":
		if l.restoring {
			return nil
		}
		if c.turn != nil {
			c.turn.tools.observe(update.ToolCallID, update.Kind, update.Title)
		}
		kind := store.ToolCall
		if update.SessionUpdate == "tool_call_update" {
			kind = store.ToolUpdate
		}
		return c.tool(kind, update.ToolCallID, update.Title, raw)
	case "plan", "plan_update", "plan_removed":
		return l.transcribe(store.PlanUpdated, raw)
	case "notice":
		if strings.TrimSpace(update.Title) == "" {
			slog.Warn("agent sent a notice without a title", "session", c.id)
			return nil
		}
		return l.transcribe(store.NoticeReceived, raw)
	case "config_option_update":
		return l.reproject(projection{ConfigOptions: update.ConfigOptions})
	case "current_mode_update":
		return l.enterMode(update.CurrentModeID)
	case "session_info_update":
		return c.record(func(e *editor) error {
			if update.Title != "" && update.Title != e.session.Title && !e.session.TitleLocked {
				e.session.Title = update.Title
				e.announce(nil)
			}
			return nil
		})
	case "usage_update":
		return c.record(func(e *editor) error {
			e.config.Usage = &update.Usage
			return e.append(store.UsageUpdated, c.turnID(), "", raw)
		})
	default:
		return nil
	}
}

func (c *conversation) turnID() string {
	if c.turn == nil {
		return ""
	}
	return c.turn.id
}

func (l *link) streamChunk(kind store.Kind, raw json.RawMessage) error {
	if l.restoring {
		return nil
	}
	var chunk struct {
		MessageID string `json:"messageId"`
		Content   struct {
			Text *string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(raw, &chunk); err != nil || chunk.Content.Text == nil {
		slog.Warn("agent sent a chunk without text", "session", l.conversation.id, "error", err)
		return nil
	}
	return l.conversation.stream(kind, chunk.MessageID, *chunk.Content.Text)
}

func (l *link) transcribe(kind store.Kind, payload json.RawMessage) error {
	if l.restoring {
		return nil
	}
	c := l.conversation
	return c.commitAll(store.NewEvent{SessionID: c.id, TurnID: c.turnID(), Kind: kind, Payload: payload})
}

func (l *link) request(peer *conn, id json.RawMessage, method string, params json.RawMessage) error {
	var r request
	var err error
	switch method {
	case "session/request_permission":
		r, err = decodePermission(params)
	case "session/request_input", "session/ask_user", "question/request":
		r, err = decodeQuestion(params)
	default:
		return peer.reject(id, codeMethodNotFound, "method not found: "+method)
	}
	if err != nil {
		return peer.reject(id, codeInvalidParams, err.Error())
	}
	c := l.conversation
	r.link = l
	r.answer = func(result outcome) {
		if err := peer.respond(id, map[string]outcome{"outcome": result}); err != nil {
			slog.Warn("response could not be delivered", "session", c.id, "error", err)
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.link != l {
		c.reply(r, cancelledOutcome)
		return nil
	}
	_, err = c.open(r)
	return err
}
