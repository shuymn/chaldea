package store

import (
	"errors"
	"fmt"
	"strings"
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
