package acp

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const (
	noneOfTheAbove = "None of the above"

	acceptOption  = "accept"
	declineOption = "decline"
)

var (
	numberedQuestion  = regexp.MustCompile(`^q(\d+)$`)
	numberedNote      = regexp.MustCompile(`_note\d*$`)
	companionSuffixes = []string{"__other", "_other", "_custom", "_note"}

	yesOrNo = []QuestionOption{{ID: "true", Label: "Yes"}, {ID: "false", Label: "No"}}
)

type QuestionOption struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type Question struct {
	ID          string           `json:"id"`
	Header      string           `json:"header"`
	Text        string           `json:"question"`
	Type        string           `json:"type"`
	Options     []QuestionOption `json:"options"`
	MultiSelect bool             `json:"multiSelect"`
	AllowCustom bool             `json:"allowCustom"`
	Secret      bool             `json:"secret"`
	Required    bool             `json:"required"`
}

type Answer struct {
	SelectedIDs []string `json:"selectedIds,omitempty"`
	CustomText  string   `json:"customText,omitempty"`
}

type field struct {
	Question
	companion     string
	syntheticNone bool
}

type enumOption struct {
	Const       string `json:"const"`
	Title       string `json:"title"`
	Description string `json:"description"`
}

type choices struct {
	Enum  []string     `json:"enum"`
	OneOf []enumOption `json:"oneOf"`
	AnyOf []enumOption `json:"anyOf"`
}

func (c choices) options() ([]QuestionOption, error) {
	options := []QuestionOption{}
	for _, value := range c.Enum {
		options = append(options, QuestionOption{ID: value, Label: value})
	}
	if titled := slices.Concat(c.OneOf, c.AnyOf); len(titled) > 0 {
		options = options[:0]
		for _, option := range titled {
			options = append(options, QuestionOption{ID: option.Const, Label: cmp.Or(option.Title, option.Const), Description: option.Description})
		}
	}
	seen := map[string]bool{}
	for _, option := range options {
		if option.ID == "" || seen[option.ID] {
			return nil, errors.New("question options need unique values")
		}
		seen[option.ID] = true
	}
	return options, nil
}

type property struct {
	Type        string `json:"type"`
	Title       string `json:"title"`
	Description string `json:"description"`
	choices
	Items choices `json:"items"`
	Meta  struct {
		Codex *struct {
			IsSecret   bool   `json:"isSecret"`
			Role       string `json:"role"`
			QuestionID string `json:"questionId"`
		} `json:"codex"`
	} `json:"_meta"`
}

type namedProperty struct {
	id string
	property
}

type elicitationSchema struct {
	Properties json.RawMessage `json:"properties"`
	Required   []string        `json:"required"`
}

func (s elicitationSchema) properties() ([]namedProperty, error) {
	if len(s.Properties) == 0 || string(s.Properties) == "null" {
		return nil, nil
	}
	decoder := json.NewDecoder(bytes.NewReader(s.Properties))
	if opening, err := decoder.Token(); err != nil || opening != json.Delim('{') {
		return nil, errors.New("form properties must be an object")
	}
	var properties []namedProperty
	for decoder.More() {
		name, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		p := namedProperty{id: name.(string)}
		if err := decoder.Decode(&p.property); err != nil {
			return nil, fmt.Errorf("form property %q: %w", p.id, err)
		}
		properties = append(properties, p)
	}
	return properties, nil
}

func companionOf(p namedProperty, bases map[string]property) string {
	base := ""
	if codex := p.Meta.Codex; codex != nil && codex.Role == "user_note" {
		base = cmp.Or(codex.QuestionID, numberedNote.ReplaceAllString(p.id, ""))
	} else {
		for _, suffix := range companionSuffixes {
			if trimmed, found := strings.CutSuffix(p.id, suffix); found {
				base = trimmed
				break
			}
		}
	}
	question, exists := bases[base]
	if p.Type != "string" || base == p.id || !exists || question.Type == "string" && len(question.Enum)+len(question.OneOf) == 0 {
		return ""
	}
	return base
}

func (s elicitationSchema) form(message string) ([]field, error) {
	properties, err := s.properties()
	if err != nil {
		return nil, err
	}
	bases := map[string]property{}
	for _, p := range properties {
		bases[p.id] = p.property
	}
	companions := map[string]string{}
	questions := slices.DeleteFunc(properties, func(p namedProperty) bool {
		base := companionOf(p, bases)
		if base != "" {
			companions[base] = p.id
		}
		return base != ""
	})
	if !slices.ContainsFunc(questions, func(p namedProperty) bool { return questionNumber(p.id) < 0 }) {
		slices.SortStableFunc(questions, func(a, b namedProperty) int { return questionNumber(a.id) - questionNumber(b.id) })
	}
	var form []field
	for _, p := range questions {
		companion := companions[p.id]
		f, err := p.field(companion)
		if err != nil {
			return nil, fmt.Errorf("form property %q: %w", p.id, err)
		}
		f.Required = slices.Contains(s.Required, p.id) || companion != "" && slices.Contains(s.Required, companion)
		if f.Text == "" && len(questions) == 1 {
			f.Text = message
		}
		if f.Text == "" {
			f.Header, f.Text = "", cmp.Or(f.Header, p.id)
		}
		form = append(form, f)
	}
	return form, nil
}

func questionNumber(id string) int {
	match := numberedQuestion.FindStringSubmatch(id)
	if match == nil {
		return -1
	}
	number, err := strconv.Atoi(match[1])
	if err != nil {
		return -1
	}
	return number
}

func (p namedProperty) field(companion string) (field, error) {
	f := field{companion: companion, Question: Question{
		ID: p.id, Header: p.Title, Text: p.Description, Type: p.Type, Options: []QuestionOption{}, AllowCustom: companion != "",
	}}
	if p.Meta.Codex != nil {
		f.Header, f.Text, f.Secret = p.Description, p.Title, p.Meta.Codex.IsSecret
	}
	var err error
	switch p.Type {
	case "string":
		f.Options, err = p.options()
		f.AllowCustom = f.AllowCustom || len(f.Options) == 0
	case "array":
		f.MultiSelect = true
		if f.Options, err = p.Items.options(); err == nil && len(f.Options) == 0 {
			err = errors.New("a list needs options")
		}
	case "boolean":
		f.Options = yesOrNo
	case "number", "integer":
		f.AllowCustom = true
	default:
		err = fmt.Errorf("unsupported type %q", p.Type)
	}
	noted := companion != "" && (p.Meta.Codex != nil || numberedNote.MatchString(companion))
	if noted && f.offers(noneOfTheAbove) {
		f.syntheticNone = true
		f.Options = slices.DeleteFunc(f.Options, func(option QuestionOption) bool { return option.ID == noneOfTheAbove })
	}
	return f, err
}

func (f field) offers(id string) bool {
	return slices.ContainsFunc(f.Options, func(option QuestionOption) bool { return option.ID == id })
}

func (f field) describe(answer Answer) []string {
	var parts []string
	for _, option := range f.Options {
		if slices.Contains(answer.SelectedIDs, option.ID) {
			parts = append(parts, option.Label)
		}
	}
	if custom := strings.TrimSpace(answer.CustomText); custom != "" {
		parts = append(parts, custom)
	}
	return parts
}

func (f field) write(answer Answer, content map[string]any) error {
	seen := map[string]bool{}
	for _, id := range answer.SelectedIDs {
		if !f.offers(id) || seen[id] {
			return fmt.Errorf("%w: unknown or repeated question option %q", ErrInvalid, id)
		}
		seen[id] = true
	}
	custom := strings.TrimSpace(answer.CustomText)
	switch {
	case len(answer.SelectedIDs) > 1 && !f.MultiSelect:
		return fmt.Errorf("%w: the question accepts one option", ErrInvalid)
	case custom != "" && !f.AllowCustom:
		return fmt.Errorf("%w: the question does not accept a custom answer", ErrInvalid)
	case custom == "" && len(answer.SelectedIDs) == 0:
		if f.Required {
			return fmt.Errorf("%w: %q needs an answer", ErrInvalid, f.Text)
		}
		return nil
	case custom != "" && len(answer.SelectedIDs) > 0 && !f.MultiSelect && strings.HasSuffix(f.companion, "_other"):
		return fmt.Errorf("%w: choose an option or write an answer", ErrInvalid)
	}
	switch {
	case f.Type == "boolean":
		content[f.ID] = answer.SelectedIDs[0] == "true"
	case f.Type == "number" || f.Type == "integer":
		number := json.Number(custom)
		if _, err := number.Int64(); err != nil && f.Type == "integer" {
			return fmt.Errorf("%w: %q needs a whole number", ErrInvalid, f.Text)
		}
		if _, err := number.Float64(); err != nil || !json.Valid([]byte(custom)) {
			return fmt.Errorf("%w: %q needs a number", ErrInvalid, f.Text)
		}
		content[f.ID] = number
	case f.companion == "" && len(f.Options) == 0:
		content[f.ID] = answer.CustomText
	default:
		if f.MultiSelect && len(answer.SelectedIDs) > 0 {
			content[f.ID] = answer.SelectedIDs
		} else if len(answer.SelectedIDs) > 0 {
			content[f.ID] = answer.SelectedIDs[0]
		} else if f.syntheticNone {
			content[f.ID] = noneOfTheAbove
		}
		if custom != "" {
			content[f.companion] = custom
		}
	}
	return nil
}

func decodeElicitation(params json.RawMessage) (request, error) {
	var wanted struct {
		Mode            string            `json:"mode"`
		Message         string            `json:"message"`
		ToolCallID      string            `json:"toolCallId"`
		RequestedSchema elicitationSchema `json:"requestedSchema"`
		Meta            json.RawMessage   `json:"_meta"`
	}
	if err := json.Unmarshal(params, &wanted); err != nil {
		return request{}, err
	}
	if wanted.Mode != "form" {
		return request{}, fmt.Errorf("unsupported elicitation mode %q", wanted.Mode)
	}
	form, err := wanted.RequestedSchema.form(wanted.Message)
	if err != nil {
		return request{}, err
	}
	var meta struct {
		ApprovalKind string `json:"codex_approval_kind"`
		Codex        struct {
			Delivery string `json:"delivery"`
		} `json:"codex"`
	}
	readable := json.Unmarshal(wanted.Meta, &meta) == nil
	if readable && meta.ApprovalKind == "mcp_tool_call" {
		form = nil
	}
	if len(form) == 0 {
		return confirmation(wanted.ToolCallID, wanted.Message), nil
	}
	r := questionnaire(wanted.Message, form, encodeElicitation)
	secret := slices.ContainsFunc(form, func(f field) bool { return f.Secret })
	r.async = readable && meta.Codex.Delivery == "async" && !secret
	return r, nil
}

func encodeElicitation(result outcome) any {
	switch {
	case result.Outcome == answered || result.OptionID == acceptOption:
		content := result.content
		if content == nil {
			content = map[string]any{}
		}
		return map[string]any{"action": "accept", "content": content}
	case result.Outcome == declined || result.OptionID == declineOption:
		return map[string]string{"action": "decline"}
	default:
		return map[string]string{"action": "cancel"}
	}
}
