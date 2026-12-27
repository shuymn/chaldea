package acp

import (
	"encoding/json"

	"github.com/shuymn/chaldea/internal/store"
)

type terminalUpdate struct {
	fields map[string]json.RawMessage
	meta   map[string]json.RawMessage
}

func decodeTerminalUpdate(raw json.RawMessage) (u terminalUpdate, err error) {
	if err = json.Unmarshal(raw, &u.fields); err != nil {
		return u, err
	}
	if json.Unmarshal(u.fields["_meta"], &u.meta) != nil {
		u.meta = nil
	}
	return u, nil
}

func (u terminalUpdate) text(field string) string {
	var text string
	if json.Unmarshal(u.meta[field], &text) == nil {
		return text
	}
	var output struct {
		Data string `json:"data"`
	}
	if json.Unmarshal(u.meta[field], &output) != nil {
		return ""
	}
	return output.Data
}

func onlyHas(fields map[string]json.RawMessage, names ...string) bool {
	remaining := len(fields)
	for _, value := range fields {
		if string(value) == "null" {
			remaining--
		}
	}
	for _, name := range names {
		if value, ok := fields[name]; ok && string(value) != "null" {
			remaining--
		}
	}
	return remaining == 0
}

func (u terminalUpdate) streamsOnly() bool {
	_, streams := u.meta["terminal_output_delta"]
	return streams && onlyHas(u.fields, "sessionUpdate", "toolCallId", "_meta") && onlyHas(u.meta, "terminal_output_delta")
}

func (u terminalUpdate) settles() bool {
	var status string
	return json.Unmarshal(u.fields["status"], &status) == nil && (status == "completed" || status == "failed")
}

func (u terminalUpdate) withOutput(text string) (json.RawMessage, error) {
	if u.meta == nil {
		u.meta = map[string]json.RawMessage{}
	}
	delete(u.meta, "terminal_output_delta")
	var err error
	if u.meta["terminal_output"], err = json.Marshal(map[string]string{"data": text}); err != nil {
		return nil, err
	}
	if u.fields["_meta"], err = json.Marshal(u.meta); err != nil {
		return nil, err
	}
	return json.Marshal(u.fields)
}

func (c *conversation) tool(kind store.Kind, toolCallID, title string, raw json.RawMessage) error {
	update, err := decodeTerminalUpdate(raw)
	if err != nil {
		return err
	}
	terminal := c.live.terminal(toolCallID)
	delta := update.text("terminal_output_delta")
	if kind == store.ToolUpdate && update.streamsOnly() {
		if delta == "" {
			return nil
		}
		terminal.unsaved = true
		return c.publishLive(kind, terminal.append(delta), raw)
	}
	if output := update.text("terminal_output"); output != "" {
		terminal.liveText = liveText{}
		terminal.append(output)
	} else if delta != "" || terminal.unsaved {
		terminal.append(delta)
		if raw, err = update.withOutput(terminal.text.String()); err != nil {
			return err
		}
	}
	commit := c.commitText
	if c.live.open.endsInsideCode() {
		commit = c.commit
	}
	if err := commit(store.NewEvent{SessionID: c.id, TurnID: c.turnID(), Kind: kind, SearchText: title, Payload: raw, Outcome: update.settles()}); err != nil {
		return err
	}
	terminal.unsaved = false
	return nil
}
