package store

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	HandoffBytes = 32 << 10

	handoffEntryShare = 4
	handoffTurnTools  = 24
)

type HandoffPreview struct {
	SessionID string `json:"sessionId"`
	Turns     int    `json:"turns"`
	Truncated bool   `json:"truncated"`
	Summary   string `json:"summary"`
}

type Handoff struct {
	FromSession string `json:"fromSession"`
	FromTarget  string `json:"fromTarget"`
	FromModel   string `json:"fromModel"`
	ToTarget    string `json:"toTarget"`
	ToModel     string `json:"toModel"`
	Turns       int    `json:"turns"`
	Summary     string `json:"summary"`
	Forked      bool   `json:"forked,omitempty"`
}

func (s *Store) HandoffPreview(ctx context.Context, sessionID string, maxBytes int) (HandoffPreview, error) {
	session, err := s.Session(ctx, sessionID)
	if err != nil {
		return HandoffPreview{}, err
	}
	return handoffPreview(ctx, s.reader, session, "", maxBytes)
}

func (t *Tx) HandoffPreview(session Session, exceptTurnID string, maxBytes int) (HandoffPreview, error) {
	return handoffPreview(t.ctx, t.tx, session, exceptTurnID, maxBytes)
}

func handoffPreview(ctx context.Context, db querier, session Session, exceptTurnID string, maxBytes int) (HandoffPreview, error) {
	preview := HandoffPreview{SessionID: session.ID}
	introduction := handoffIntroduction(session)
	remaining := maxBytes - len(introduction)
	if remaining <= 0 {
		return preview, fmt.Errorf("a handoff needs more than %d bytes", len(introduction))
	}

	rows, err := db.QueryContext(ctx, `
		SELECT turn_id, kind, payload_json ->> '$.messageId', payload_json ->> '$.content.text',
			payload_json ->> '$.toolCallId', payload_json ->> '$.title', payload_json ->> '$.kind',
			payload_json ->> '$.status', payload_json ->> '$.path',
			payload_json ->> '$.fromTarget', payload_json ->> '$.toTarget',
			CASE WHEN payload_json ->> '$.forked' THEN payload_json ->> '$.fromSession' END,
			CASE WHEN kind = ?2 THEN payload_json END
		FROM events
		WHERE session_id = ?1 AND in_handoff = 1 AND (?3 = '' OR turn_id <> ?3)
		ORDER BY seq DESC`, session.ID, UserMessage, exceptTurnID)
	if err != nil {
		return preview, err
	}
	defer rows.Close()

	var turns []string
	var turn handoffTurn
	settle := func() bool {
		text, clipped := turn.render(maxBytes / handoffEntryShare)
		turn.records = nil
		preview.Truncated = preview.Truncated || clipped
		if text == "" {
			return true
		}
		if len(text) > remaining {
			preview.Truncated = true
			if len(turns) > 0 {
				return false
			}
			text = clip(text, remaining)
		}
		remaining -= len(text)
		turns = append(turns, text)
		if turn.id != "" {
			preview.Turns++
		}
		return true
	}
	for rows.Next() {
		var turnID string
		var record handoffRecord
		if err := rows.Scan(&turnID, &record.kind, &record.messageID, &record.text, &record.toolCallID, &record.title,
			&record.toolKind, &record.status, &record.path, &record.fromTarget, &record.toTarget, &record.forkedFrom, &record.prompt); err != nil {
			return preview, err
		}
		if turnID != turn.id && len(turn.records) > 0 && !settle() {
			break
		}
		turn.id = turnID
		turn.records = append(turn.records, record)
	}
	if err := rows.Err(); err != nil {
		return preview, err
	}
	settle()
	if len(turns) == 0 {
		return preview, nil
	}
	slices.Reverse(turns)
	preview.Summary = strings.TrimRight(introduction+strings.Join(turns, ""), "\n")
	return preview, nil
}

func handoffIntroduction(session Session) string {
	return fmt.Sprintf("This conversation continues work that another agent session started. Its most recent turns follow, oldest first.\n"+
		"Inspect earlier history verbatim with the chaldea MCP tools `history_search` and `history_read` (`sessionId: %q`), and attachments with `attachment_read`.\n", session.ID)
}

type handoffRecord struct {
	kind       Kind
	messageID  *string
	text       *string
	toolCallID *string
	title      *string
	toolKind   *string
	status     *string
	path       *string
	fromTarget *string
	toTarget   *string
	forkedFrom *string
	prompt     *string
}

type handoffTurn struct {
	id      string
	records []handoffRecord
}

type handoffTool struct {
	kind, title, status string
}

func (t handoffTurn) tools() map[string]handoffTool {
	tools := map[string]handoffTool{}
	for _, record := range slices.Backward(t.records) {
		if record.kind != ToolCall && record.kind != ToolUpdate {
			continue
		}
		id := value(record.toolCallID)
		tool := tools[id]
		tools[id] = handoffTool{
			kind:   overriding(record.toolKind, tool.kind),
			title:  overriding(record.title, tool.title),
			status: overriding(record.status, tool.status),
		}
	}
	return tools
}

func (t handoffTurn) render(entryBytes int) (text string, clipped bool) {
	bounded := func(entry string) string {
		clipped = clipped || len(entry) > entryBytes
		return clip(entry, entryBytes)
	}
	var entries, toolOrder []string
	tools := t.tools()
	listed := map[string]bool{}
	flushTools := func() {
		shown := toolOrder[:min(len(toolOrder), handoffTurnTools)]
		var lines []string
		for _, id := range shown {
			tool := tools[id]
			lines = append(lines, "- "+strings.Join(strings.Fields(tool.kind+" "+tool.title), " ")+outcomeSuffix(tool.status))
		}
		if omitted := len(toolOrder) - len(shown); omitted > 0 {
			lines = append(lines, fmt.Sprintf("- and %d more", omitted))
		}
		if len(lines) > 0 {
			entries = append(entries, "Tools:\n"+bounded(strings.Join(lines, "\n")))
		}
		toolOrder = nil
	}
	var answer strings.Builder
	flushAnswer := func() {
		if text := strings.TrimSpace(answer.String()); text != "" {
			entries = append(entries, "Assistant:\n"+bounded(text))
		}
		answer.Reset()
	}

	for _, record := range slices.Backward(t.records) {
		if record.kind != AgentMessageChunk {
			flushAnswer()
		}
		switch record.kind {
		case ToolCall, ToolUpdate:
			if id := value(record.toolCallID); !listed[id] {
				listed[id] = true
				toolOrder = append(toolOrder, id)
			}
		case AgentMessage, AgentMessageChunk:
			flushTools()
			answer.WriteString(value(record.text))
		case UserMessage:
			flushTools()
			var prompt Prompt
			if json.Unmarshal([]byte(value(record.prompt)), &prompt) == nil {
				entries = append(entries, "User:\n"+bounded(strings.TrimSpace(prompt.AgentText())))
			}
		case HandoffRecorded:
			flushTools()
			if origin := value(record.forkedFrom); origin != "" {
				entries = append(entries, fmt.Sprintf("Forked from session %q.", origin))
			} else {
				entries = append(entries, fmt.Sprintf("Handed off from %s to %s.", value(record.fromTarget), value(record.toTarget)))
			}
		case ArtifactRegistered:
			flushTools()
			entries = append(entries, fmt.Sprintf("Artifact: %s (%s)", value(record.title), value(record.path)))
		}
	}
	flushAnswer()
	flushTools()
	if len(entries) == 0 {
		return "", clipped
	}
	return "\n---\n" + strings.Join(entries, "\n\n") + "\n", clipped
}

func outcomeSuffix(status string) string {
	switch status {
	case "completed", "failed":
		return " (" + status + ")"
	default:
		return ""
	}
}

func value(text *string) string {
	if text == nil {
		return ""
	}
	return *text
}

func overriding(text *string, current string) string {
	if value(text) == "" {
		return current
	}
	return *text
}

func clip(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	const omission = "\n[…]\n"
	kept := max(0, limit-len(omission))
	head, tail := kept*2/3, len(text)-(kept-kept*2/3)
	for head > 0 && !utf8.RuneStart(text[head]) {
		head--
	}
	for tail < len(text) && !utf8.RuneStart(text[tail]) {
		tail++
	}
	return text[:head] + omission + text[tail:]
}
