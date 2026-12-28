package mcp

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	defaultMatches = 20
	maxMatches     = 100
	defaultTurns   = 10
	maxTurns       = 50
)

type Backend struct {
	Store            *store.Store
	Manager          *acp.Manager
	RegisterArtifact func(ctx context.Context, sessionID string, artifact store.Artifact, content *string) (store.Artifact, error)
}

type object = map[string]any

type tool struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	InputSchema object `json:"inputSchema"`
	Meta        object `json:"_meta"`
}

func newTool(name, description string, properties object, required ...string) tool {
	return tool{
		Name: name, Description: description,
		InputSchema: object{"type": "object", "properties": properties, "required": append([]string{}, required...)},
		Meta:        object{"antigravity/alwaysLoad": true},
	}
}

func property(kind, description string) object {
	return object{"type": kind, "description": description}
}

func (b Backend) tools(ctx context.Context, sessionID string) ([]tool, error) {
	session, err := b.Store.Session(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	target := property("string", "Agent target (the target of this session by default)")
	if enabled := b.Manager.EnabledTargets(session.Host); len(enabled) > 0 {
		target["enum"] = enabled
	}
	return []tool{
		newTool("history_search", "Search the recorded history of this session, of another session, or of all sessions.", object{
			"query":       property("string", "Words that must all occur"),
			"sessionId":   property("string", "Session to search (this session by default)"),
			"allSessions": property("boolean", "List every session that contains the words"),
			"limit":       property("integer", fmt.Sprintf("Maximum number of results (%d by default)", defaultMatches)),
		}, "query"),
		newTool("history_read", "Read recent turns of this session or of another session verbatim, oldest first.", object{
			"sessionId": property("string", "Session to read (this session by default)"),
			"turns":     property("integer", fmt.Sprintf("Number of turns (%d by default)", defaultTurns)),
			"beforeSeq": property("integer", "Read the turns before this position, as returned by an earlier call"),
		}),
		newTool("attachment_read", "Read an attachment from a recorded message by its attachmentId.", object{
			"attachmentId": property("string", "Attachment ID from history_read or a handoff summary"),
		}, "attachmentId"),
		newTool("subagent_spawn", "Start a subagent session in this workspace and return its answer.", object{
			"prompt": property("string", "Task for the subagent"),
			"target": target,
			"model":  property("string", "Model ID or display name (uses target default when omitted)"),
			"effort": property("string", "Reasoning effort / thought level (uses model/target default when omitted)"),
			"title":  property("string", "Session title"),
			"wait":   property("boolean", "Wait for the answer (true by default)"),
		}, "prompt"),
		newTool("session_create", "Create an independent main session on this host and return its link without waiting for an answer.", object{
			"prompt":      property("string", "First message; the session stays idle when omitted"),
			"title":       property("string", "Session title"),
			"repository":  property("string", "Absolute repository path (the repository of this session by default)"),
			"worktree":    property("string", "Absolute path of an existing worktree of the repository"),
			"newWorktree": property("boolean", "Create a worktree on a new branch (not available in plan mode)"),
			"additionalDirectories": object{
				"type": "array", "items": property("string", "Absolute directory path"),
				"description": "Further directories the session may use (those of this session by default in the same repository)",
			},
			"handoff": property("boolean", "Give the session the context of this session with its first message"),
			"target":  target,
			"model":   property("string", "Model ID or display name (inherited or target default when omitted)"),
			"effort":  property("string", "Reasoning effort / thought level (inherited or model default when omitted)"),
			"mode":    property("string", "Permission mode ID or display name, at most as permissive as that of this session"),
		}),
		newTool("artifact_upsert", "Show an HTML widget or a Markdown document to the operator.", object{
			"kind":    object{"type": "string", "enum": []store.ArtifactKind{store.ArtifactWidget, store.ArtifactMarkdown}},
			"title":   property("string", "Artifact title"),
			"content": property("string", "Complete content"),
			"path":    property("string", "File to read instead of content"),
		}, "kind", "title"),
	}, nil
}

type contentBlock struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     []byte `json:"data,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
}

func textBlock(text string) contentBlock { return contentBlock{Type: "text", Text: text} }

type toolResult struct {
	Content []contentBlock `json:"content"`
	IsError bool           `json:"isError,omitempty"`
}

func (b Backend) call(ctx context.Context, sessionID string, raw json.RawMessage) (any, error) {
	var params struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, err
	}
	if len(params.Arguments) == 0 {
		params.Arguments = json.RawMessage(`{}`)
	}
	run := map[string]func(context.Context, string, json.RawMessage) (any, error){
		"history_search":  with(b.search),
		"history_read":    with(b.read),
		"attachment_read": with(b.readAttachment),
		"subagent_spawn":  with(b.spawn),
		"session_create":  with(b.start),
		"artifact_upsert": with(b.register),
	}[params.Name]
	if run == nil {
		return nil, &rpcError{codeInvalidParams, "unknown tool: " + params.Name}
	}
	result, err := run(ctx, sessionID, params.Arguments)
	if err != nil {
		return toolResult{Content: []contentBlock{textBlock(err.Error())}, IsError: true}, nil
	}
	if block, ok := result.(contentBlock); ok {
		return toolResult{Content: []contentBlock{block}}, nil
	}
	encoded, err := json.Marshal(result)
	return toolResult{Content: []contentBlock{textBlock(string(encoded))}}, err
}

func with[A any](run func(context.Context, string, A) (any, error)) func(context.Context, string, json.RawMessage) (any, error) {
	return func(ctx context.Context, sessionID string, raw json.RawMessage) (any, error) {
		var arguments A
		if err := json.Unmarshal(raw, &arguments); err != nil {
			return nil, err
		}
		return run(ctx, sessionID, arguments)
	}
}

func bounded(requested, fallback, limit int) int {
	if requested <= 0 {
		return fallback
	}
	return min(requested, limit)
}

type searchArguments struct {
	Query       string `json:"query"`
	SessionID   string `json:"sessionId"`
	AllSessions bool   `json:"allSessions"`
	Limit       int    `json:"limit"`
}

type foundSession struct {
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
	Target    string `json:"target"`
	UpdatedAt string `json:"updatedAt"`
}

func (b Backend) search(ctx context.Context, sessionID string, a searchArguments) (any, error) {
	limit := bounded(a.Limit, defaultMatches, maxMatches)
	if !a.AllSessions {
		searched := cmp.Or(a.SessionID, sessionID)
		if _, err := b.Store.Session(ctx, searched); err != nil {
			return nil, err
		}
		matches, err := b.Store.SearchEvents(ctx, searched, a.Query, limit)
		return object{"sessionId": searched, "matches": matches}, err
	}
	ids, err := b.Store.Search(ctx, a.Query)
	if err != nil {
		return nil, err
	}
	found := []foundSession{}
	for _, id := range ids[:min(limit, len(ids))] {
		session, err := b.Store.Session(ctx, id)
		if err != nil {
			return nil, err
		}
		found = append(found, foundSession{session.ID, session.Title, session.Target, session.UpdatedAt})
	}
	return object{"sessions": found}, nil
}

type readArguments struct {
	SessionID string `json:"sessionId"`
	Turns     int    `json:"turns"`
	BeforeSeq int64  `json:"beforeSeq"`
}

func (b Backend) read(ctx context.Context, sessionID string, a readArguments) (any, error) {
	transcript, err := b.Manager.Transcript(ctx, cmp.Or(a.SessionID, sessionID), a.BeforeSeq, bounded(a.Turns, defaultTurns, maxTurns))
	if err != nil {
		return nil, err
	}
	text, err := transcript.Text()
	return object{
		"sessionId": transcript.SessionID, "transcript": text,
		"hasEarlier": transcript.HasEarlier, "beforeSeq": transcript.BeforeSeq,
	}, err
}

type attachmentArguments struct {
	AttachmentID string `json:"attachmentId"`
}

func (b Backend) readAttachment(ctx context.Context, _ string, a attachmentArguments) (any, error) {
	if a.AttachmentID == "" {
		return nil, errors.New("attachmentId is required")
	}
	attachment, data, err := b.Manager.ReadAttachment(ctx, a.AttachmentID)
	switch {
	case err != nil:
		return nil, err
	case strings.HasPrefix(attachment.MimeType, "image/"):
		return contentBlock{Type: "image", Data: data, MimeType: attachment.MimeType}, nil
	case utf8.Valid(data):
		return textBlock(string(data)), nil
	default:
		return nil, fmt.Errorf("an attachment of type %s cannot be shown", attachment.MimeType)
	}
}

type spawnArguments struct {
	Prompt string `json:"prompt"`
	Target string `json:"target"`
	Model  string `json:"model"`
	Effort string `json:"effort"`
	Title  string `json:"title"`
	Wait   *bool  `json:"wait"`
}

func (b Backend) spawn(ctx context.Context, sessionID string, a spawnArguments) (any, error) {
	return b.Manager.Spawn(ctx, sessionID, acp.SpawnRequest{
		Prompt: a.Prompt, Target: a.Target, Model: a.Model, Effort: a.Effort, Title: a.Title, Wait: a.Wait == nil || *a.Wait,
	})
}

type startArguments struct {
	Prompt                string   `json:"prompt"`
	Title                 string   `json:"title"`
	Repository            string   `json:"repository"`
	Worktree              string   `json:"worktree"`
	NewWorktree           bool     `json:"newWorktree"`
	AdditionalDirectories []string `json:"additionalDirectories"`
	Handoff               bool     `json:"handoff"`
	Target                string   `json:"target"`
	Model                 string   `json:"model"`
	Effort                string   `json:"effort"`
	Mode                  string   `json:"mode"`
}

func (b Backend) start(ctx context.Context, sessionID string, a startArguments) (any, error) {
	return b.Manager.StartSession(ctx, sessionID, acp.StartRequest(a))
}

type artifactArguments struct {
	Kind    store.ArtifactKind `json:"kind"`
	Title   string             `json:"title"`
	Content *string            `json:"content"`
	Path    string             `json:"path"`
}

func (b Backend) register(ctx context.Context, sessionID string, a artifactArguments) (any, error) {
	if !slices.Contains([]store.ArtifactKind{store.ArtifactWidget, store.ArtifactMarkdown}, a.Kind) {
		return nil, errors.New("kind must be widget or markdown")
	}
	return b.RegisterArtifact(ctx, sessionID, store.Artifact{Kind: a.Kind, Title: a.Title, Path: a.Path}, a.Content)
}
