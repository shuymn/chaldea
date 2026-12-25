package acp

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/shuymn/chaldea/internal/store"
)

type outcome struct {
	Outcome     string   `json:"outcome"`
	OptionID    string   `json:"optionId,omitempty"`
	SelectedIDs []string `json:"selectedIds,omitempty"`
	CustomText  string   `json:"customText,omitempty"`
}

type QuestionOutcome = outcome

var cancelledOutcome = outcome{Outcome: "cancelled"}

type request struct {
	turnID   string
	link     *link
	question *Question
	details  map[string]any
	options  map[string]bool
	answer   func(outcome)
}

type QuestionOption struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type Question struct {
	Header      string           `json:"header,omitempty"`
	Text        string           `json:"question"`
	Options     []QuestionOption `json:"options"`
	MultiSelect bool             `json:"multiSelect,omitempty"`
	AllowCustom bool             `json:"allowCustom,omitempty"`
}

func decodePermission(params json.RawMessage) (request, error) {
	var wanted struct {
		ToolCall json.RawMessage   `json:"toolCall"`
		Options  []json.RawMessage `json:"options"`
	}
	if err := json.Unmarshal(params, &wanted); err != nil {
		return request{}, err
	}
	r := request{options: map[string]bool{}, details: map[string]any{"toolCall": wanted.ToolCall, "options": wanted.Options}}
	for _, raw := range wanted.Options {
		var option struct {
			OptionID string `json:"optionId"`
		}
		if err := json.Unmarshal(raw, &option); err != nil {
			return request{}, err
		}
		r.options[option.OptionID] = true
	}
	return r, nil
}

func decodeQuestion(params json.RawMessage) (request, error) {
	var question Question
	if err := json.Unmarshal(params, &question); err != nil {
		return request{}, err
	}
	return newQuestion(question)
}

func newQuestion(question Question) (request, error) {
	if strings.TrimSpace(question.Text) == "" {
		return request{}, errors.New("question is required")
	}
	if len(question.Options) == 0 && !question.AllowCustom {
		return request{}, errors.New("a question needs options or a custom answer")
	}
	question.Options = append([]QuestionOption{}, question.Options...)
	r := request{question: &question, options: map[string]bool{}}
	for i := range question.Options {
		option := &question.Options[i]
		if option.ID == "" {
			option.ID = option.Label
		}
		if option.Label == "" || r.options[option.ID] {
			return request{}, errors.New("question options need labels and unique ids")
		}
		r.options[option.ID] = true
	}
	r.details = map[string]any{
		"header": question.Header, "question": question.Text, "options": question.Options,
		"multiSelect": question.MultiSelect, "allowCustom": question.AllowCustom,
	}
	return r, nil
}

func (r request) isQuestion() bool { return r.question != nil }

func (r request) status() store.Status {
	if r.isQuestion() {
		return store.StatusInput
	}
	return store.StatusApproval
}

func (r request) requested() store.Kind {
	if r.isQuestion() {
		return store.QuestionRequested
	}
	return store.PermissionRequested
}

func (r request) accept(answer outcome) error {
	if !r.isQuestion() {
		if !r.options[answer.OptionID] {
			return fmt.Errorf("%w: unknown permission option %q", ErrInvalid, answer.OptionID)
		}
		return nil
	}
	seen := map[string]bool{}
	for _, id := range answer.SelectedIDs {
		if !r.options[id] || seen[id] {
			return fmt.Errorf("%w: unknown or repeated question option %q", ErrInvalid, id)
		}
		seen[id] = true
	}
	switch {
	case len(answer.SelectedIDs) == 0 && answer.CustomText == "":
		return fmt.Errorf("%w: an answer is required", ErrInvalid)
	case len(answer.SelectedIDs) > 1 && !r.question.MultiSelect:
		return fmt.Errorf("%w: the question accepts one option", ErrInvalid)
	case answer.CustomText != "" && !r.question.AllowCustom:
		return fmt.Errorf("%w: the question does not accept a custom answer", ErrInvalid)
	}
	return nil
}

func requestIdentity(isQuestion bool) (key string, resolved store.Kind) {
	if isQuestion {
		return "questionId", store.QuestionResolved
	}
	return "permissionId", store.PermissionResolved
}

func (e *editor) resolve(isQuestion bool, id, turnID string, details map[string]any) error {
	key, kind := requestIdentity(isQuestion)
	details[key], details["status"] = id, e.session.Status
	return e.append(kind, turnID, "", details)
}

func (e *editor) cancelRequests(open map[string]request) error {
	for _, id := range slices.Sorted(maps.Keys(open)) {
		r := open[id]
		if err := e.resolve(r.isQuestion(), id, r.turnID, map[string]any{"outcome": cancelledOutcome}); err != nil {
			return err
		}
	}
	return nil
}

func (c *conversation) open(r request) (id string, err error) {
	if c.turn != nil && c.turn.cancelled {
		c.reply(r, cancelledOutcome)
		return "", nil
	}
	r.turnID = c.turnID()
	id = rand.Text()
	key, _ := requestIdentity(r.isQuestion())
	details := maps.Clone(r.details)
	details[key] = id
	streamed := c.live.all(c.id, r.turnID)
	if err := c.record(func(e *editor) error {
		if err := appendAll(e.tx, streamed); err != nil {
			return err
		}
		e.session.Status = r.status()
		e.session.Unread = true
		e.touch()
		return e.append(r.requested(), r.turnID, "", details)
	}); err != nil {
		return "", err
	}
	c.live.saved()
	c.requests[id] = r
	return id, nil
}

func (c *conversation) status(except ...string) store.Status {
	if c.turn != nil {
		return c.statusOver(store.StatusWorking, except...)
	}
	return c.statusOver(store.StatusIdle, except...)
}

func (c *conversation) statusOver(status store.Status, except ...string) store.Status {
	for id, r := range c.requests {
		if slices.Contains(except, id) {
			continue
		}
		if status = r.status(); status == store.StatusApproval {
			break
		}
	}
	return status
}

func (c *conversation) requestsOf(l *link) map[string]request {
	open := maps.Clone(c.requests)
	maps.DeleteFunc(open, func(_ string, r request) bool { return r.link != l })
	return open
}

func (c *conversation) takeRequests() map[string]request {
	open := maps.Clone(c.requests)
	c.withdraw(open)
	return open
}

func (c *conversation) withdraw(open map[string]request) {
	for id, r := range open {
		delete(c.requests, id)
		c.reply(r, cancelledOutcome)
	}
}

func (c *conversation) reply(r request, result outcome) {
	c.manager.spawn(func() { r.answer(result) })
}

func (c *conversation) respond(ctx context.Context, requestID, id string, question bool, answer outcome) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	r, open := c.requests[id]
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		if !open || r.isQuestion() != question {
			return fmt.Errorf("%w: request %q is not open", ErrInvalid, id)
		}
		if err := r.accept(answer); err != nil {
			return err
		}
		e.session.Status = c.status(id)
		return e.resolve(question, id, r.turnID, map[string]any{"outcome": answer})
	})
	if err != nil || !applied {
		return err
	}
	delete(c.requests, id)
	c.reply(r, answer)
	return nil
}

func (c *conversation) ask(ctx context.Context, question Question) (QuestionOutcome, error) {
	r, err := newQuestion(question)
	if err != nil {
		return QuestionOutcome{}, fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	answered := make(chan outcome, 1)
	r.answer = func(result outcome) { answered <- result }
	c.mu.Lock()
	id, err := c.open(r)
	c.mu.Unlock()
	if err != nil {
		return QuestionOutcome{}, err
	}
	select {
	case result := <-answered:
		return result, nil
	case <-c.manager.ctx.Done():
		return QuestionOutcome{}, errStopped
	case <-ctx.Done():
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if r, unanswered := c.requests[id]; unanswered {
		open := map[string]request{id: r}
		c.withdraw(open)
		if err := c.record(func(e *editor) error {
			e.session.Status = c.status()
			return e.cancelRequests(open)
		}); err != nil {
			return QuestionOutcome{}, err
		}
	}
	return cancelledOutcome, context.Cause(ctx)
}
