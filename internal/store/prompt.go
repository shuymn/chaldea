package store

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode"
)

type Quote struct {
	SourceID    string `json:"sourceId"`
	Kind        string `json:"kind"`
	Title       string `json:"title"`
	StartOffset int    `json:"startOffset"`
	EndOffset   int    `json:"endOffset"`
	Excerpt     string `json:"excerpt"`
	Comment     string `json:"comment"`
}

type PromptPart struct {
	Text  string `json:"text,omitempty"`
	Quote *Quote `json:"quote,omitempty"`
}

type Prompt struct {
	Parts []PromptPart `json:"parts"`
}

func NewPrompt(parts ...PromptPart) Prompt {
	normalized := []PromptPart{}
	for _, part := range parts {
		last := len(normalized) - 1
		switch {
		case part.Quote != nil:
			normalized = append(normalized, PromptPart{Quote: part.Quote})
		case part.Text == "":
		case last >= 0 && normalized[last].Quote == nil:
			normalized[last].Text += part.Text
		default:
			normalized = append(normalized, part)
		}
	}
	return Prompt{Parts: normalized}
}

func TextPrompt(text string) Prompt { return NewPrompt(PromptPart{Text: text}) }

func (p *Prompt) UnmarshalJSON(raw []byte) error {
	var stored struct {
		Parts  []PromptPart `json:"parts"`
		Text   string       `json:"text"`
		Quotes []Quote      `json:"quotes"`
	}
	if err := json.Unmarshal(raw, &stored); err != nil {
		return err
	}
	if len(stored.Parts) == 0 {
		for i := range stored.Quotes {
			stored.Parts = append(stored.Parts, PromptPart{Quote: &stored.Quotes[i]})
		}
		stored.Parts = append(stored.Parts, PromptPart{Text: stored.Text})
	}
	if slices.ContainsFunc(stored.Parts, func(part PromptPart) bool { return part.Text != "" && part.Quote != nil }) {
		return errors.New("a prompt part is either text or a quote")
	}
	*p = NewPrompt(stored.Parts...)
	return nil
}

func (p Prompt) Validate() error {
	blank := true
	for _, part := range p.Parts {
		quote := part.Quote
		if quote == nil {
			blank = blank && strings.TrimSpace(part.Text) == ""
			continue
		}
		blank = false
		if strings.TrimSpace(quote.Excerpt) == "" {
			return errors.New("a quote needs an excerpt")
		}
		if quote.StartOffset < 0 || quote.EndOffset < quote.StartOffset {
			return errors.New("quote offsets must be an ascending range")
		}
	}
	if blank {
		return errors.New("text is required")
	}
	return nil
}

func (p Prompt) Then(next Prompt) Prompt {
	if len(p.Parts) == 0 || len(next.Parts) == 0 {
		return NewPrompt(slices.Concat(p.Parts, next.Parts)...)
	}
	return NewPrompt(slices.Concat(p.Parts, []PromptPart{{Text: "\n\n"}}, next.Parts)...)
}

func (p Prompt) proseStart() int {
	return slices.IndexFunc(p.Parts, func(part PromptPart) bool { return strings.TrimSpace(part.Text) != "" })
}

func (p Prompt) SplitCommand() (command string, rest Prompt) {
	start := p.proseStart()
	if start < 0 {
		return "", p
	}
	text := strings.TrimSpace(p.Parts[start].Text)
	command = text
	if end := strings.IndexFunc(text, unicode.IsSpace); end >= 0 {
		command = text[:end]
	}
	_, remainder, _ := strings.Cut(p.Parts[start].Text, command)
	parts := slices.Clone(p.Parts)
	parts[start].Text = strings.TrimLeftFunc(remainder, unicode.IsSpace)
	return command, NewPrompt(parts...)
}

func (p Prompt) Summary() string {
	start := p.proseStart()
	if start < 0 {
		for _, part := range p.Parts {
			if part.Quote != nil {
				return part.Quote.summary()
			}
		}
		return ""
	}
	var b strings.Builder
	for _, part := range p.Parts[start:] {
		if part.Quote != nil {
			b.WriteString("“" + part.Quote.summary() + "”")
		} else {
			b.WriteString(part.Text)
		}
	}
	return strings.TrimSpace(b.String())
}

func (p Prompt) SearchText() string {
	var text strings.Builder
	var comments []string
	for _, part := range p.Parts {
		if part.Quote != nil {
			comments = append(comments, part.Quote.Comment)
		} else {
			text.WriteString(part.Text)
		}
	}
	return strings.TrimSpace(strings.Join(append([]string{text.String()}, comments...), "\n"))
}

func (p Prompt) AgentText() string {
	var references, body strings.Builder
	start, number := p.proseStart(), 0
	for i, part := range p.Parts {
		quote := part.Quote
		if quote == nil {
			body.WriteString(part.Text)
			continue
		}
		number++
		if start >= 0 && i > start {
			fmt.Fprintf(&body, "[Quote %d]", number)
		}
		fmt.Fprintf(&references, "Quote %d from %s %q (source %q, characters %d-%d):\n%s\n",
			number, quote.kind(), quote.Title, quote.SourceID, quote.StartOffset, quote.EndOffset, prefixLines("> ", quote.Excerpt))
		if comment := strings.TrimSpace(quote.Comment); comment != "" {
			fmt.Fprintf(&references, "Comment on quote %d:\n%s\n", number, prefixLines("  ", comment))
		}
		references.WriteByte('\n')
	}
	return references.String() + strings.TrimSpace(body.String())
}

func (q Quote) summary() string {
	return strings.Join(strings.Fields(cmp.Or(strings.TrimSpace(q.Comment), q.Excerpt)), " ")
}

func (q Quote) kind() string {
	if q.Kind == "" {
		return "source"
	}
	return strings.Join(strings.Fields(q.Kind), " ")
}

func prefixLines(prefix, text string) string {
	return prefix + strings.ReplaceAll(strings.TrimRight(text, "\n"), "\n", "\n"+prefix)
}
