package store

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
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

type Attachment struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	MimeType string `json:"mimeType"`
	Size     int64  `json:"size"`
	Width    int    `json:"width,omitempty"`
	Height   int    `json:"height,omitempty"`
}

type PromptPart struct {
	Text       string      `json:"text,omitempty"`
	Quote      *Quote      `json:"quote,omitempty"`
	Attachment *Attachment `json:"attachment,omitempty"`
}

type Prompt struct {
	Parts []PromptPart `json:"parts"`
}

type Segment struct {
	Text       string
	Attachment *Attachment
}

var attachmentID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func ValidAttachmentID(id string) bool { return attachmentID.MatchString(id) }

func (p PromptPart) prose() bool { return p.Quote == nil && p.Attachment == nil }

func (p PromptPart) ambiguous() bool {
	return p.Text != "" && !p.prose() || p.Quote != nil && p.Attachment != nil
}

func NewPrompt(parts ...PromptPart) Prompt {
	normalized := []PromptPart{}
	for _, part := range parts {
		last := len(normalized) - 1
		switch {
		case part.Quote != nil:
			normalized = append(normalized, PromptPart{Quote: part.Quote})
		case part.Attachment != nil:
			normalized = append(normalized, PromptPart{Attachment: part.Attachment})
		case part.Text == "":
		case last >= 0 && normalized[last].prose():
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
	if slices.ContainsFunc(stored.Parts, PromptPart.ambiguous) {
		return errors.New("a prompt part is either text, a quote, or an attachment")
	}
	*p = NewPrompt(stored.Parts...)
	return nil
}

func (p Prompt) Validate() error {
	blank := true
	for _, part := range p.Parts {
		var err error
		switch {
		case part.Quote != nil:
			err = part.Quote.validate()
		case part.Attachment != nil:
			err = part.Attachment.validate()
		default:
			blank = blank && strings.TrimSpace(part.Text) == ""
			continue
		}
		if err != nil {
			return err
		}
		blank = false
	}
	if blank {
		return errors.New("text is required")
	}
	return nil
}

func (q Quote) validate() error {
	if strings.TrimSpace(q.Excerpt) == "" {
		return errors.New("a quote needs an excerpt")
	}
	if q.StartOffset < 0 || q.EndOffset < q.StartOffset {
		return errors.New("quote offsets must be an ascending range")
	}
	return nil
}

func (a Attachment) validate() error {
	switch {
	case !ValidAttachmentID(a.ID):
		return errors.New("an attachment needs a valid id")
	case strings.TrimSpace(a.Name) == "":
		return errors.New("an attachment needs a name")
	case a.MimeType == "":
		return errors.New("an attachment needs a media type")
	case a.Size <= 0:
		return errors.New("an attachment must not be empty")
	case a.Width < 0 || a.Height < 0:
		return errors.New("attachment dimensions must not be negative")
	default:
		return nil
	}
}

func (p Prompt) HasAttachments() bool {
	return slices.ContainsFunc(p.Parts, func(part PromptPart) bool { return part.Attachment != nil })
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
		return p.fallbackSummary()
	}
	var b strings.Builder
	for _, part := range p.Parts[start:] {
		switch {
		case part.Quote != nil:
			b.WriteString("“" + part.Quote.summary() + "”")
		case part.Attachment != nil:
			b.WriteString("[" + part.Attachment.label() + "]")
		default:
			b.WriteString(part.Text)
		}
	}
	return strings.TrimSpace(b.String())
}

func (p Prompt) fallbackSummary() string {
	attached := ""
	for _, part := range p.Parts {
		if part.Quote != nil {
			return part.Quote.summary()
		}
		if part.Attachment != nil && attached == "" {
			attached = part.Attachment.label()
		}
	}
	return attached
}

func (p Prompt) SearchText() string {
	var text strings.Builder
	var details []string
	for _, part := range p.Parts {
		switch {
		case part.Quote != nil:
			details = append(details, part.Quote.Comment)
		case part.Attachment != nil:
			details = append(details, part.Attachment.Name)
		default:
			text.WriteString(part.Text)
		}
	}
	return strings.TrimSpace(strings.Join(append([]string{text.String()}, details...), "\n"))
}

func (p Prompt) Segments() []Segment {
	var references, text strings.Builder
	var body []Segment
	flush := func() {
		if strings.TrimSpace(text.String()) != "" {
			body = append(body, Segment{Text: text.String()})
		}
		text.Reset()
	}
	begun, number := false, 0
	for _, part := range p.Parts {
		switch {
		case part.Quote != nil:
			number++
			if begun {
				fmt.Fprintf(&text, "[Quote %d]", number)
			}
			references.WriteString(part.Quote.reference(number))
		case part.Attachment != nil:
			flush()
			body = append(body, Segment{Attachment: part.Attachment})
			begun = true
		default:
			text.WriteString(part.Text)
			begun = begun || strings.TrimSpace(part.Text) != ""
		}
	}
	flush()
	if len(body) > 0 {
		last := len(body) - 1
		body[last].Text = strings.TrimRightFunc(body[last].Text, unicode.IsSpace)
		body[0].Text = strings.TrimLeftFunc(body[0].Text, unicode.IsSpace)
	}
	if references.Len() == 0 {
		return body
	}
	if len(body) == 0 || body[0].Attachment != nil {
		return slices.Insert(body, 0, Segment{Text: references.String()})
	}
	body[0].Text = references.String() + body[0].Text
	return body
}

func (p Prompt) AgentText() string {
	var b strings.Builder
	for _, segment := range p.Segments() {
		if segment.Attachment != nil {
			b.WriteString(segment.Attachment.reference())
		} else {
			b.WriteString(segment.Text)
		}
	}
	return b.String()
}

func (a Attachment) label() string { return strings.Join(strings.Fields(a.Name), " ") }

func (a Attachment) reference() string {
	kind := "Attachment"
	if strings.HasPrefix(a.MimeType, "image/") {
		kind = "Image"
	}
	return fmt.Sprintf("[%s: %s (attachmentId: %q)]", kind, a.label(), a.ID)
}

func (q Quote) reference(number int) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Quote %d from %s %q (source %q, characters %d-%d):\n%s\n",
		number, q.kind(), q.Title, q.SourceID, q.StartOffset, q.EndOffset, prefixLines("> ", q.Excerpt))
	if comment := strings.TrimSpace(q.Comment); comment != "" {
		fmt.Fprintf(&b, "Comment on quote %d:\n%s\n", number, prefixLines("  ", comment))
	}
	b.WriteByte('\n')
	return b.String()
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
