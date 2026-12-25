package store

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

var quoteReference = regexp.MustCompile(`\[Quote ([1-9][0-9]{0,5})\]`)

type Quote struct {
	SourceID    string `json:"sourceId"`
	Kind        string `json:"kind"`
	Title       string `json:"title"`
	StartOffset int    `json:"startOffset"`
	EndOffset   int    `json:"endOffset"`
	Excerpt     string `json:"excerpt"`
	Comment     string `json:"comment"`
}

type Prompt struct {
	Text   string  `json:"text"`
	Quotes []Quote `json:"quotes,omitempty"`
}

func (p Prompt) Validate() error {
	if strings.TrimSpace(p.Text) == "" && len(p.Quotes) == 0 {
		return errors.New("text is required")
	}
	for _, quote := range p.Quotes {
		if strings.TrimSpace(quote.Excerpt) == "" {
			return errors.New("a quote needs an excerpt")
		}
		if quote.StartOffset < 0 || quote.EndOffset < quote.StartOffset {
			return errors.New("quote offsets must be an ascending range")
		}
	}
	return nil
}

type Segment struct {
	Text  string
	Quote *Quote
}

func (p Prompt) Segments() []Segment {
	var inline []Segment
	referenced := make([]bool, len(p.Quotes))
	written := 0
	for _, match := range quoteReference.FindAllStringSubmatchIndex(p.Text, -1) {
		index := p.quoteAt(p.Text[match[2]:match[3]])
		if index < 0 || referenced[index] {
			continue
		}
		referenced[index] = true
		inline = append(inline, Segment{Text: p.Text[written:match[0]]}, Segment{Quote: &p.Quotes[index]})
		written = match[1]
	}
	inline = append(inline, Segment{Text: p.Text[written:]})
	var segments []Segment
	for index := range p.Quotes {
		if !referenced[index] {
			segments = append(segments, Segment{Quote: &p.Quotes[index]})
		}
	}
	return append(segments, inline...)
}

func (p Prompt) quoteAt(number string) int {
	if position, err := strconv.Atoi(number); err == nil && position <= len(p.Quotes) {
		return position - 1
	}
	return -1
}

func (p Prompt) Then(next Prompt) Prompt {
	text := quoteReference.ReplaceAllStringFunc(next.Text, func(reference string) string {
		index := next.quoteAt(quoteReference.FindStringSubmatch(reference)[1])
		if index < 0 {
			return reference
		}
		return fmt.Sprintf("[Quote %d]", len(p.Quotes)+index+1)
	})
	if p.Text != "" && text != "" {
		text = "\n\n" + text
	}
	return Prompt{Text: p.Text + text, Quotes: slices.Concat(p.Quotes, next.Quotes)}
}

func (p Prompt) SearchText() string {
	parts := []string{p.Text}
	for _, quote := range p.Quotes {
		parts = append(parts, quote.Comment)
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

func (p Prompt) AgentText() string {
	var b strings.Builder
	for i, quote := range p.Quotes {
		fmt.Fprintf(&b, "Quote %d from %s %q (source %q, characters %d-%d):\n%s\n",
			i+1, quote.kind(), quote.Title, quote.SourceID, quote.StartOffset, quote.EndOffset, prefixLines("> ", quote.Excerpt))
		if comment := strings.TrimSpace(quote.Comment); comment != "" {
			fmt.Fprintf(&b, "Comment on quote %d:\n%s\n", i+1, prefixLines("  ", comment))
		}
		b.WriteByte('\n')
	}
	b.WriteString(p.Text)
	return b.String()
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
