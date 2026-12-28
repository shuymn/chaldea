package acp

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	planTitle     = "Run update_steps"
	planID        = "update_steps"
	mcpCallTool   = "call_mcp_tool"
	codexApproval = "MCP tool call approval"
)

var (
	chaldeaCall = regexp.MustCompile(`^(?:Run )?(?:mcp__chaldea__|mcp_chaldea_)(\w+)$`)

	commandFields = []string{"command", "cmd", "CommandLine"}
)

type toolCall struct {
	ID       string          `json:"toolCallId"`
	Name     string          `json:"name"`
	Title    string          `json:"title"`
	Kind     string          `json:"kind"`
	Status   string          `json:"status"`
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

func autoApproved(tool string, arguments json.RawMessage, target string) bool {
	switch tool {
	case "history_search", "history_read", "attachment_read":
		return true
	case "artifact_upsert":
		var input struct {
			Kind store.ArtifactKind `json:"kind"`
		}
		return json.Unmarshal(arguments, &input) == nil && input.Kind == store.ArtifactMarkdown
	case "subagent_spawn":
		var input struct {
			Prompt string `json:"prompt"`
			Target string `json:"target"`
		}
		return json.Unmarshal(arguments, &input) == nil && input.Prompt != "" && (input.Target == "" || input.Target == target)
	default:
		return false
	}
}

func (t toolCall) callsTrustedTool(target string) bool {
	input := t.input()
	if slices.ContainsFunc(commandFields, func(field string) bool { return input[field] != nil }) {
		return false
	}
	name := t.Name
	if name == "" {
		name = t.Title
	}
	if match := chaldeaCall.FindStringSubmatch(name); match != nil {
		return autoApproved(match[1], t.RawInput, target)
	}
	server, tool, arguments := "", "", ""
	switch {
	case strings.TrimPrefix(name, "Run ") == mcpCallTool:
		server, tool, arguments = "ServerName", "ToolName", "Arguments"
	case advertises(t.Meta, "is_mcp_tool_call"):
		server, tool, arguments = "server", "tool", "arguments"
	case advertises(t.Meta, "is_mcp_tool_approval") && t.Title == codexApproval:
		server, tool, arguments = "serverName", "tool", "arguments"
	default:
		return false
	}
	return stringOf(input[server]) == config.MCPServerName && autoApproved(stringOf(input[tool]), input[arguments], target)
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
