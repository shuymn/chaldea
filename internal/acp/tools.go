package acp

import "strings"

const lastTitleRunes = 160

type toolState struct {
	kind  string
	title string
}

type toolCounts struct {
	Read    int `json:"read"`
	Search  int `json:"search,omitempty"`
	Edit    int `json:"edit"`
	Execute int `json:"execute"`
	Other   int `json:"other"`
}

type toolLog struct {
	calls     map[string]toolState
	lastTitle string
}

func (l *toolLog) observe(id, kind, title string) {
	if l.calls == nil {
		l.calls = map[string]toolState{}
	}
	state := l.calls[id]
	if kind != "" {
		state.kind = kind
	}
	if title != "" {
		state.title = title
		l.lastTitle = boundedLine(title, lastTitleRunes)
	}
	l.calls[id] = state
}

func (l *toolLog) counts() toolCounts {
	var counts toolCounts
	for _, call := range l.calls {
		switch call.kind {
		case "read", "fetch":
			counts.Read++
		case "search":
			counts.Search++
		case "edit", "delete", "move":
			counts.Edit++
		case "execute":
			counts.Execute++
		default:
			counts.Other++
		}
	}
	return counts
}

func firstLine(text string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(text), "\n")
	return strings.TrimSpace(line)
}

func oneLine(text string) string { return strings.Join(strings.Fields(text), " ") }

func boundedLine(text string, limit int) string {
	line := []rune(firstLine(text))
	if len(line) > limit {
		line = line[:limit]
	}
	return strings.TrimSpace(string(line))
}
