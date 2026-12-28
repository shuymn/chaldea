package acp

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/shuymn/chaldea/internal/store"
)

const (
	answered = "answered"
	declined = "declined"
	selected = "selected"

	interactionPrefix = "interaction_"
	interactionField  = "answer"
)

type outcome struct {
	Outcome  string            `json:"outcome"`
	OptionID string            `json:"optionId,omitempty"`
	Answers  map[string]Answer `json:"answers,omitempty"`

	content map[string]any
}

var cancelledOutcome = outcome{Outcome: "cancelled"}

type permissionOption struct {
	ID   string `json:"optionId"`
	Name string `json:"name"`
	Kind string `json:"kind"`
}

type request struct {
	turnID  string
	link    *link
	rpcID   string
	async   bool
	call    toolCall
	options []permissionOption
	form    []field
	details map[string]any
	encode  func(outcome) any
	answer  func(outcome)
}

func encodePermission(result outcome) any {
	return map[string]any{"outcome": outcome{Outcome: result.Outcome, OptionID: result.OptionID}}
}

func encodeInteraction(result outcome) any {
	if chosen, ok := result.content[interactionField].(string); ok {
		return encodePermission(outcome{Outcome: selected, OptionID: chosen})
	}
	return encodePermission(cancelledOutcome)
}

func decodePermission(params json.RawMessage) (request, error) {
	var wanted struct {
		ToolCall json.RawMessage   `json:"toolCall"`
		Options  []json.RawMessage `json:"options"`
		Meta     json.RawMessage   `json:"_meta"`
	}
	if err := json.Unmarshal(params, &wanted); err != nil {
		return request{}, err
	}
	r := request{encode: encodePermission, details: map[string]any{"toolCall": wanted.ToolCall, "options": wanted.Options}}
	if len(wanted.ToolCall) > 0 {
		if err := json.Unmarshal(wanted.ToolCall, &r.call); err != nil {
			return request{}, err
		}
	}
	if len(r.call.Meta) == 0 {
		r.call.Meta = wanted.Meta
	}
	for _, raw := range wanted.Options {
		var option permissionOption
		if err := json.Unmarshal(raw, &option); err != nil {
			return request{}, err
		}
		r.options = append(r.options, option)
	}
	if !strings.HasPrefix(r.call.ID, interactionPrefix) {
		return r, nil
	}
	choice := field{Question: Question{ID: interactionField, Text: r.call.Title, Type: "string", Options: []QuestionOption{}, Required: true}}
	for _, option := range r.options {
		choice.Options = append(choice.Options, QuestionOption{ID: option.ID, Label: option.Name})
	}
	return questionnaire(r.call.Title, []field{choice}, encodeInteraction), nil
}

func confirmation(toolCallID, message string) request {
	options := []permissionOption{
		{ID: acceptOption, Name: "Allow", Kind: "allow_once"},
		{ID: declineOption, Name: "Decline", Kind: "reject_once"},
	}
	shown := map[string]string{"toolCallId": toolCallID, "title": message}
	return request{
		call: toolCall{ID: toolCallID}, options: options, encode: encodeElicitation,
		details: map[string]any{"toolCall": shown, "options": options},
	}
}

func questionnaire(message string, form []field, encode func(outcome) any) request {
	questions := make([]Question, len(form))
	for i, f := range form {
		questions[i] = f.Question
	}
	return request{form: form, encode: encode, details: map[string]any{"message": message, "questions": questions}}
}

func (r request) isQuestion() bool { return r.form != nil }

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

func (r request) grant() (outcome, bool) {
	for _, kind := range []string{"allow_once", "allow_always"} {
		for _, option := range r.options {
			if option.Kind == kind {
				return outcome{Outcome: selected, OptionID: option.ID}, true
			}
		}
	}
	return outcome{}, false
}

func (r request) accept(answer *outcome) error {
	if !r.isQuestion() {
		if !slices.ContainsFunc(r.options, func(option permissionOption) bool { return option.ID == answer.OptionID }) {
			return fmt.Errorf("%w: unknown permission option %q", ErrInvalid, answer.OptionID)
		}
		return nil
	}
	if answer.Outcome != answered {
		return nil
	}
	answer.content = map[string]any{}
	known := map[string]bool{}
	for _, f := range r.form {
		known[f.ID] = true
		if err := f.write(answer.Answers[f.ID], answer.content); err != nil {
			return err
		}
	}
	for id := range answer.Answers {
		if !known[id] {
			return fmt.Errorf("%w: unknown question %q", ErrInvalid, id)
		}
	}
	if len(answer.content) == 0 {
		return fmt.Errorf("%w: an answer is required", ErrInvalid)
	}
	return nil
}

func (r request) transcribed(answer outcome) store.Prompt {
	var blocks []string
	for _, f := range r.form {
		if text := strings.Join(f.describe(answer.Answers[f.ID]), "\n"); text != "" {
			question := strings.ReplaceAll(strings.TrimSpace(f.Text), "\n", "\n> ")
			blocks = append(blocks, "> "+question+"\n\n"+text)
		}
	}
	return store.TextPrompt(strings.Join(blocks, "\n\n"))
}

func (r request) recorded(answer outcome) outcome {
	answer.Answers = maps.Clone(answer.Answers)
	for _, f := range r.form {
		if f.Secret {
			delete(answer.Answers, f.ID)
		}
	}
	return answer
}

func (r request) summary(answer outcome) string {
	var parts []string
	for _, f := range r.form {
		part, text := oneLine(f.Text), oneLine(strings.Join(f.describe(answer.Answers[f.ID]), ", "))
		if answer.Outcome == answered {
			if text == "" {
				continue
			}
			if !f.Secret {
				part += " — " + text
			}
		}
		parts = append(parts, part)
	}
	return strings.Join(parts, " · ")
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

func (c *conversation) open(r request, trusted bool) error {
	if c.turn != nil && c.turn.cancelled {
		c.reply(r, cancelledOutcome)
		return nil
	}
	if granted, ok := r.grant(); ok && trusted {
		c.reply(r, granted)
		return nil
	}
	r.turnID = c.turnID()
	id := rand.Text()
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
		return err
	}
	c.live.saved()
	c.requests[id] = r
	return nil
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

func (c *conversation) retract(open map[string]request) error {
	if len(open) == 0 {
		return nil
	}
	c.withdraw(open)
	c.resumeSteers()
	return c.record(func(e *editor) error {
		e.session.Status = c.status()
		return e.cancelRequests(open)
	})
}

func (c *conversation) reply(r request, result outcome) {
	c.manager.spawn(func() { r.answer(result) })
}

func (c *conversation) respond(ctx context.Context, requestID, id string, question bool, answer outcome) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.flushDetached(); err != nil {
		return err
	}
	r, open := c.requests[id]
	var next continuation
	applied, err := c.apply(ctx, requestID, func(e *editor) error {
		if !open || r.isQuestion() != question {
			return fmt.Errorf("%w: request %q is not open", ErrInvalid, id)
		}
		if err := r.accept(&answer); err != nil {
			return err
		}
		e.session.Status = c.status(id)
		details := map[string]any{"outcome": r.recorded(answer)}
		if question {
			details["summary"] = r.summary(answer)
		}
		if err := e.resolve(question, id, r.turnID, details); err != nil {
			return err
		}
		if !r.async || c.turn != nil || answer.Outcome != answered || e.session.ReadOnly {
			return nil
		}
		t, err := c.begin(e, requestID, r.transcribed(answer), c.statusOver(store.StatusWorking, id), operator)
		if err != nil {
			return err
		}
		t.answers, t.link = &r, r.link
		next.turn = t
		return nil
	})
	if err != nil || !applied {
		return err
	}
	delete(c.requests, id)
	if next.turn != nil {
		c.proceed(next)
		return nil
	}
	c.reply(r, answer)
	c.resumeSteers()
	c.vacate()
	return nil
}
