package acp

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/shuymn/chaldea/internal/config"
)

const (
	planTitle     = "Run update_steps"
	planID        = "update_steps"
	mcpCallTool   = "call_mcp_tool"
	codexApproval = "MCP tool call approval"
)

var (
	chaldeaTools = []string{"history_search", "history_read", "subagent_spawn", "artifact_upsert"}

	chaldeaCall = regexp.MustCompile(`^(?:Run )?(?:mcp__chaldea__|mcp_chaldea_)(\w+)$`)

	commandFields = []string{"command", "cmd", "CommandLine"}
)

type toolCall struct {
	ID       string          `json:"toolCallId"`
	Name     string          `json:"name"`
	Title    string          `json:"title"`
	Kind     string          `json:"kind"`
	RawInput json.RawMessage `json:"rawInput"`
	Meta     json.RawMessage `json:"_meta"`
}

func (t toolCall) identified() bool { return t.Name != "" || t.Title != "" || len(t.RawInput) > 0 }

func (t toolCall) input() (fields map[string]json.RawMessage) {
	if json.Unmarshal(t.RawInput, &fields) != nil {
		return nil
	}
	return fields
}

func stringOf(raw json.RawMessage) (value string) {
	if json.Unmarshal(raw, &value) != nil {
		return ""
	}
	return value
}

func (t toolCall) callsChaldea() bool {
	input := t.input()
	if slices.ContainsFunc(commandFields, func(field string) bool { return input[field] != nil }) {
		return false
	}
	name := t.Name
	if name == "" {
		name = t.Title
	}
	if match := chaldeaCall.FindStringSubmatch(name); match != nil {
		return slices.Contains(chaldeaTools, match[1])
	}
	switch {
	case strings.TrimPrefix(name, "Run ") == mcpCallTool:
		return stringOf(input["ServerName"]) == config.MCPServerName
	case advertises(t.Meta, "is_mcp_tool_call"):
		return stringOf(input["server"]) == config.MCPServerName && slices.Contains(chaldeaTools, stringOf(input["tool"]))
	case advertises(t.Meta, "is_mcp_tool_approval"):
		return t.Title == codexApproval && stringOf(input["serverName"]) == config.MCPServerName
	default:
		return false
	}
}

func (t toolCall) plan() (json.RawMessage, bool) {
	var input struct {
		Steps []struct {
			Title  string `json:"title"`
			Status string `json:"status"`
		} `json:"steps"`
	}
	if json.Unmarshal(t.RawInput, &input) != nil || input.Steps == nil {
		return nil, false
	}
	entries := []map[string]string{}
	for _, step := range input.Steps {
		if step.Status == "done" {
			step.Status = "completed"
		}
		entries = append(entries, map[string]string{"content": step.Title, "status": step.Status, "priority": "medium"})
	}
	encoded, err := json.Marshal(map[string]any{
		"sessionUpdate": "plan_update",
		"plan":          map[string]any{"type": "items", "planId": planID, "entries": entries},
	})
	return encoded, err == nil
}
