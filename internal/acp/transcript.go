package acp

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/shuymn/chaldea/internal/store"
)

func (t Transcript) Text() (string, error) {
	var blocks []string
	add := func(kind store.Kind, raw json.RawMessage) error {
		block, err := transcriptBlock(kind, raw)
		if block != "" {
			blocks = append(blocks, block)
		}
		return err
	}
	for _, event := range t.Events {
		if err := add(event.Kind, event.Payload); err != nil {
			return "", err
		}
	}
	for _, frame := range t.Live {
		if err := add(frame.Kind, frame.Payload); err != nil {
			return "", err
		}
	}
	return strings.Join(blocks, "\n\n"), nil
}

func transcriptBlock(kind store.Kind, raw json.RawMessage) (string, error) {
	switch kind {
	case store.UserMessage:
		return described(raw, func(prompt store.Prompt) string { return "User:\n" + prompt.AgentText() })
	case store.AgentMessage, store.AgentMessageChunk:
		return described(raw, func(payload store.TextPayload) string { return "Assistant:\n" + payload.Content.Text })
	case store.ToolCall:
		return described(raw, func(payload struct {
			Title string `json:"title"`
		}) string {
			return "Tool: " + payload.Title
		})
	case store.HandoffRecorded:
		return described(raw, func(payload struct {
			FromSession string `json:"fromSession"`
			FromTarget  string `json:"fromTarget"`
			ToTarget    string `json:"toTarget"`
			Forked      bool   `json:"forked"`
		}) string {
			if payload.Forked {
				return "Forked from session " + payload.FromSession
			}
			return fmt.Sprintf("Handed off from %s to %s", payload.FromTarget, payload.ToTarget)
		})
	case store.ArtifactRegistered:
		return described(raw, func(payload struct {
			Title string `json:"title"`
			Path  string `json:"path"`
		}) string {
			return fmt.Sprintf("Artifact: %s (%s)", payload.Title, payload.Path)
		})
	case store.TurnResumed:
		return "Resumed after daemon restart.", nil
	case store.TurnFailed:
		return described(raw, func(payload struct {
			Error string `json:"error"`
		}) string {
			return "Failed: " + payload.Error
		})
	default:
		return "", nil
	}
}

func described[P any](raw json.RawMessage, describe func(P) string) (string, error) {
	var payload P
	if err := json.Unmarshal(raw, &payload); err != nil {
		return "", err
	}
	return describe(payload), nil
}
