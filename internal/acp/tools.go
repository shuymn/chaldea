package acp

type toolState struct {
	kind  string
	title string
}

type toolCounts struct {
	Read    int `json:"read"`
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
		l.lastTitle = title
	}
	l.calls[id] = state
}

func (l *toolLog) counts() toolCounts {
	var counts toolCounts
	for _, call := range l.calls {
		switch call.kind {
		case "read", "search", "fetch":
			counts.Read++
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
