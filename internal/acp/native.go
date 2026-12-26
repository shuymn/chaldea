package acp

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/shuymn/chaldea/internal/store"
)

const agentEnded = "the parent agent ended"

type subagentUpdate struct {
	SessionID             string          `json:"sessionId"`
	Title                 json.RawMessage `json:"title"`
	Description           json.RawMessage `json:"description"`
	Cwd                   json.RawMessage `json:"cwd"`
	AdditionalDirectories []string        `json:"additionalDirectories"`
	Capabilities          json.RawMessage `json:"capabilities"`
	State                 *struct {
		State      string `json:"state"`
		StopReason string `json:"stopReason"`
		Error      *struct {
			Message string `json:"message"`
		} `json:"error"`
	} `json:"state"`
}

type sessionMessage struct {
	MessageID          string `json:"messageId"`
	SenderSessionID    string `json:"senderSessionId"`
	RecipientSessionID string `json:"recipientSessionId"`
	SenderMessageID    string `json:"senderMessageId"`
	RecipientMessageID string `json:"recipientMessageId"`
	Content            []struct {
		Text string `json:"text"`
	} `json:"content"`
}

func (l *link) child(acpSessionID string) *conversation {
	l.childMu.Lock()
	defer l.childMu.Unlock()
	return l.children[acpSessionID]
}

func (l *link) family() []*conversation {
	l.childMu.Lock()
	defer l.childMu.Unlock()
	var family []*conversation
	for _, c := range l.children {
		family = append(family, c)
	}
	return family
}

func (l *link) adopt(update subagentUpdate) (*conversation, error) {
	if c := l.child(update.SessionID); c != nil {
		return c, nil
	}
	root := l.conversation
	m := root.manager
	session, err := m.Store.NativeSubagent(context.Background(), root.id, update.SessionID)
	if errors.Is(err, store.ErrSessionNotFound) {
		session.ID = rand.Text()
		err = m.Store.Update(context.Background(), func(tx *store.Tx) error {
			parent, err := tx.Session(root.id)
			if err != nil {
				return err
			}
			encoded, err := json.Marshal(newSessionConfig(nil, ""))
			if err != nil {
				return err
			}
			directories := parent.AdditionalDirectories
			if update.AdditionalDirectories != nil {
				directories = update.AdditionalDirectories
			}
			return createSession(tx, "", store.Session{
				ID: session.ID, ParentID: parent.ID, Kind: store.KindSubagent, ACPSessionID: update.SessionID, ReadOnly: true,
				Title: stringOf(update.Title), Description: stringOf(update.Description),
				Host: parent.Host, Target: parent.Target, Branch: parent.Branch,
				Cwd: cmp.Or(stringOf(update.Cwd), parent.Cwd), AdditionalDirectories: directories,
				Status: store.StatusIdle, Lifecycle: store.LifecycleActive, Config: encoded,
			})
		})
	}
	if err != nil {
		return nil, err
	}
	c := m.conversation(session.ID)
	c.mu.Lock()
	c.owner = l
	c.mu.Unlock()
	l.childMu.Lock()
	l.children[update.SessionID] = c
	l.childMu.Unlock()
	return c, nil
}

func patch(target *string, raw json.RawMessage, cleared string) (changed bool) {
	if raw == nil {
		return false
	}
	previous := *target
	*target = cmp.Or(stringOf(raw), cleared)
	return *target != previous
}

func (l *link) updateSubagent(raw json.RawMessage) error {
	var update subagentUpdate
	if err := json.Unmarshal(raw, &update); err != nil || update.SessionID == "" || update.SessionID == l.acpSessionID {
		slog.Warn("agent sent a malformed subagent update", "session", l.conversation.id, "error", err)
		return nil
	}
	replaying := l.opening.Load()
	c, err := l.adopt(update)
	if err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.record(func(e *editor) error {
		parent, err := e.tx.Session(e.session.ParentID)
		if err != nil {
			return err
		}
		changed := !e.session.TitleLocked && patch(&e.session.Title, update.Title, "")
		changed = patch(&e.session.Description, update.Description, "") || changed
		changed = patch(&e.session.Cwd, update.Cwd, parent.Cwd) || changed
		if update.Capabilities != nil {
			canCancel := advertises(update.Capabilities, "cancel")
			changed = changed || canCancel != e.session.CanCancel
			e.session.CanCancel = canCancel
		}
		if changed {
			e.announce(nil)
		}
		return nil
	}); err != nil || replaying || update.State == nil {
		return err
	}
	switch update.State.State {
	case "running", "requires_action":
		return c.beginNative()
	case "idle", "unknown":
	default:
		return nil
	}
	if c.turn == nil {
		return c.flushDetached()
	}
	if update.State.StopReason != "error" {
		return c.complete(c.turn, update.State.StopReason)
	}
	failure := "the subagent failed"
	if update.State.Error != nil {
		failure = cmp.Or(update.State.Error.Message, failure)
	}
	return c.finish(c.turn, store.TurnFailed, map[string]any{"error": failure})
}

func (c *conversation) beginNative() error {
	if c.turn != nil {
		return nil
	}
	if err := c.flushDetached(); err != nil {
		return err
	}
	t := &turn{
		id: rand.Text(), startedAt: time.Now(), link: c.owner, delivered: true,
		stop: func() {}, sent: make(chan struct{}), done: make(chan struct{}),
	}
	status := c.statusOver(store.StatusWorking)
	if err := c.record(func(e *editor) error {
		e.session.Status = status
		e.touch()
		return e.append(store.TurnStarted, t.id, "", map[string]any{"requestId": "", "status": status})
	}); err != nil {
		return err
	}
	c.turn = t
	return nil
}

func (l *link) deliverMessage(viewedBy string, raw json.RawMessage) error {
	var message sessionMessage
	if err := json.Unmarshal(raw, &message); err != nil {
		slog.Warn("agent sent a malformed session message", "session", l.conversation.id, "error", err)
		return nil
	}
	var content strings.Builder
	for _, block := range message.Content {
		content.WriteString(block.Text)
	}
	text := content.String()
	if strings.TrimSpace(text) == "" || l.opening.Load() {
		return nil
	}
	recipient, linked := viewedBy, message.SenderMessageID
	if viewedBy == message.SenderSessionID {
		recipient, linked = message.RecipientSessionID, message.RecipientMessageID
		if sender := l.child(viewedBy); sender != nil {
			if err := sender.sendNative(message.MessageID, text); err != nil {
				return err
			}
		}
	}
	if c := l.child(recipient); c != nil {
		return c.receiveNative(text, message.MessageID, linked)
	}
	return nil
}

func (c *conversation) sendNative(messageID, text string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.seen(messageID) {
		return nil
	}
	return c.commitAll(store.NewEvent{
		SessionID: c.id, TurnID: c.turnID(), Kind: store.AgentMessage, SearchText: text,
		Payload: store.TextPayload{MessageID: messageID, Content: store.TextContent{Type: "text", Text: text}},
	})
}

func (c *conversation) receiveNative(text string, messageIDs ...string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.seen(messageIDs...) {
		return nil
	}
	if err := c.beginNative(); err != nil {
		return err
	}
	if err := c.commitAll(); err != nil {
		return err
	}
	prompt := store.TextPrompt(text)
	return c.record(func(e *editor) error {
		if e.session.Title == "" && !e.session.TitleLocked {
			e.session.Title = firstLine(text)
			e.announce(nil)
		}
		return e.append(store.UserMessage, c.turnID(), prompt.SearchText(), prompt)
	})
}

func (c *conversation) seen(messageIDs ...string) bool {
	repeated := slices.ContainsFunc(messageIDs, func(id string) bool { return id != "" && c.messages[id] })
	for _, id := range messageIDs {
		c.messages[id] = true
	}
	return repeated
}

func (l *link) cancelSession(acpSessionID string) error {
	return l.agent.notify("session/cancel", map[string]string{"sessionId": acpSessionID})
}

func (c *conversation) stopNative(session store.Session) {
	c.takeRequests()
	if l := c.owner; l != nil && session.CanCancel {
		c.manager.spawn(func() {
			l.agent.dispatching(func() {
				if err := l.cancelSession(session.ACPSessionID); err != nil {
					slog.Warn("cancel could not be delivered", "session", c.id, "error", err)
				}
			})
		})
	}
}

func (l *link) dismissChildren() {
	for _, c := range l.family() {
		l.conversation.manager.spawn(func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			if err := c.retract(c.requestsOf(l)); err != nil {
				slog.Error("withdrawn requests could not be recorded", "session", c.id, "error", err)
			}
		})
	}
}

func (l *link) orphan() {
	for _, c := range l.family() {
		if err := c.disown(l); err != nil {
			slog.Error("the end of a subagent could not be recorded", "session", c.id, "error", err)
		}
	}
}

func (c *conversation) disown(l *link) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.owner != l {
		return nil
	}
	c.owner = nil
	err := c.record(func(e *editor) error {
		if e.session.CanCancel {
			e.session.CanCancel = false
			e.announce(nil)
		}
		return nil
	})
	if c.turn != nil {
		return errors.Join(err, c.finish(c.turn, store.TurnFailed, map[string]any{"error": agentEnded}))
	}
	return errors.Join(err, c.retract(c.requestsOf(l)), c.flushDetached())
}
