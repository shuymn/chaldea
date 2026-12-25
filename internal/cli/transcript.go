package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/store"
)

type transcriptPayload struct {
	store.TextPayload
	ToolCallID   string `json:"toolCallId"`
	Title        string `json:"title"`
	Path         string `json:"path"`
	Error        string `json:"error"`
	FromTarget   string `json:"fromTarget"`
	ToTarget     string `json:"toTarget"`
	ContextReset bool   `json:"contextReset"`
}

func writeTranscript(w io.Writer, transcript acp.Transcript) error {
	var blocks []string
	add := func(kind store.Kind, raw json.RawMessage) error {
		block, err := transcriptBlock(kind, raw)
		if block != "" {
			blocks = append(blocks, block)
		}
		return err
	}
	for _, event := range transcript.Events {
		if err := add(event.Kind, event.Payload); err != nil {
			return err
		}
	}
	for _, frame := range transcript.Live {
		if err := add(frame.Kind, frame.Payload); err != nil {
			return err
		}
	}
	if len(blocks) == 0 {
		return nil
	}
	_, err := fmt.Fprintln(w, strings.Join(blocks, "\n\n"))
	return err
}

func transcriptBlock(kind store.Kind, raw json.RawMessage) (string, error) {
	var payload transcriptPayload
	switch kind {
	case store.UserMessage:
	case store.AgentMessage, store.AgentMessageChunk, store.ToolCall, store.HandoffRecorded,
		store.ArtifactRegistered, store.TurnFailed, store.SessionUpdated:
		if err := json.Unmarshal(raw, &payload); err != nil {
			return "", err
		}
	default:
		return "", nil
	}
	switch kind {
	case store.UserMessage:
		var prompt store.Prompt
		err := json.Unmarshal(raw, &prompt)
		return "User:\n" + prompt.AgentText(), err
	case store.AgentMessage, store.AgentMessageChunk:
		return "Assistant:\n" + payload.Content.Text, nil
	case store.ToolCall:
		return "Tool: " + payload.Title, nil
	case store.HandoffRecorded:
		return fmt.Sprintf("Handed off from %s to %s", payload.FromTarget, payload.ToTarget), nil
	case store.ArtifactRegistered:
		return fmt.Sprintf("Artifact: %s (%s)", payload.Title, payload.Path), nil
	case store.TurnFailed:
		return "Failed: " + payload.Error, nil
	default:
		if payload.ContextReset {
			return "Context reset", nil
		}
		return "", nil
	}
}
