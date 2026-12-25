package cli

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"text/tabwriter"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const usage = `Usage:
  chaldea [flags]                                      run the daemon
  chaldea sessions
  chaldea transcript <session-id> [--turns N]
  chaldea send <session-id> <text> [--steer|--queue]
  chaldea search <query> [--session <session-id>]
  chaldea handoff-preview <session-id>
  chaldea subagent spawn --parent <session-id> [--target <target>] [--title <title>] <prompt>
  chaldea artifact <session-id> --kind widget|markdown --title <title> --file <path>
  chaldea question --session <session-id> [--header <header>] [--option <label>]... [--multi] [--custom] <question>
  chaldea version

Every command accepts --socket <path> (CHALDEA_SOCKET) and --json.
--parent and --session of a question default to CHALDEA_SESSION_ID.
`

type Environment struct {
	Getenv  func(string) string
	DataDir string
	Stdout  io.Writer
	Stderr  io.Writer
}

type invocation struct {
	Environment
	flags  *flag.FlagSet
	socket string
	json   bool
}

func IsCommand(args []string) bool { return len(args) > 0 && !strings.HasPrefix(args[0], "-") }

func Run(ctx context.Context, args []string, environment Environment) error {
	name, args := args[0], args[1:]
	i := &invocation{Environment: environment, flags: flag.NewFlagSet("chaldea "+name, flag.ContinueOnError)}
	i.flags.SetOutput(environment.Stderr)
	i.flags.StringVar(&i.socket, "socket", "", "daemon socket ("+config.SocketVariable+")")
	i.flags.BoolVar(&i.json, "json", false, "print JSON")
	switch name {
	case "sessions":
		return i.sessions(ctx, args)
	case "transcript":
		return i.transcript(ctx, args)
	case "send":
		return i.send(ctx, args)
	case "search":
		return i.search(ctx, args)
	case "handoff-preview":
		return i.handoffPreview(ctx, args)
	case "subagent":
		return i.subagent(ctx, args)
	case "artifact":
		return i.artifact(ctx, args)
	case "question":
		return i.question(ctx, args)
	case "version":
		_, err := fmt.Fprintln(i.Stdout, "chaldea", config.Version)
		return err
	case "help":
		_, err := io.WriteString(i.Stdout, usage)
		return err
	default:
		return fmt.Errorf("unknown command %q; run chaldea help", name)
	}
}

func (i *invocation) parse(args []string, names ...string) ([]string, error) {
	var positional, literal []string
	if end := slices.Index(args, "--"); end >= 0 {
		args, literal = args[:end], args[end+1:]
	}
	for {
		if err := i.flags.Parse(args); err != nil {
			return nil, err
		}
		if i.flags.NArg() == 0 {
			break
		}
		positional = append(positional, i.flags.Arg(0))
		args = i.flags.Args()[1:]
	}
	positional = append(positional, literal...)
	if len(positional) != len(names) {
		return nil, fmt.Errorf("expected %d arguments (%s), got %d", len(names), strings.Join(names, ", "), len(positional))
	}
	return positional, nil
}

func (i *invocation) client() *client {
	for _, socket := range []string{i.socket, i.Getenv(config.SocketVariable)} {
		if socket != "" {
			return newClient(socket)
		}
	}
	return newClient(filepath.Join(i.DataDir, SocketName))
}

func (i *invocation) print(value any, text func(io.Writer) error) error {
	if !i.json {
		return text(i.Stdout)
	}
	encoder := json.NewEncoder(i.Stdout)
	encoder.SetEscapeHTML(false)
	return encoder.Encode(value)
}

type sessionPayload struct {
	SessionID string `json:"sessionId"`
}

func listSessions(ctx context.Context, c *client) ([]store.Session, error) {
	var listed struct {
		Sessions []store.Session `json:"sessions"`
	}
	err := c.query(ctx, "session.list", struct{}{}, &listed)
	return listed.Sessions, err
}

func (i *invocation) printSessions(sessions []store.Session) error {
	return i.print(sessions, func(w io.Writer) error {
		table := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
		for _, s := range sessions {
			fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\n", s.ID, s.Status, s.Lifecycle, s.Target, s.Title)
		}
		return table.Flush()
	})
}

func (i *invocation) sessions(ctx context.Context, args []string) error {
	if _, err := i.parse(args); err != nil {
		return err
	}
	sessions, err := listSessions(ctx, i.client())
	if err != nil {
		return err
	}
	return i.printSessions(sessions)
}

func (i *invocation) transcript(ctx context.Context, args []string) error {
	turns := i.flags.Int("turns", 0, "number of recent turns")
	positional, err := i.parse(args, "session-id")
	if err != nil {
		return err
	}
	var transcript acp.Transcript
	if err := i.client().query(ctx, "session.transcript", map[string]any{"sessionId": positional[0], "limit": *turns}, &transcript); err != nil {
		return err
	}
	return i.print(transcript, func(w io.Writer) error { return writeTranscript(w, transcript) })
}

func (i *invocation) send(ctx context.Context, args []string) error {
	steer := i.flags.Bool("steer", false, "interrupt the running turn")
	queue := i.flags.Bool("queue", false, "wait for the running turn")
	positional, err := i.parse(args, "session-id", "text")
	if err != nil {
		return err
	}
	kind := "session.prompt"
	switch {
	case *steer && *queue:
		return errors.New("choose either --steer or --queue")
	case *steer:
		kind = "session.steer"
	case *queue:
		kind = "session.queue.add"
	}
	return i.client().command(ctx, kind, map[string]string{"sessionId": positional[0], "text": positional[1]})
}

func (i *invocation) search(ctx context.Context, args []string) error {
	sessionID := i.flags.String("session", "", "search the history of one session")
	positional, err := i.parse(args, "query")
	if err != nil {
		return err
	}
	c := i.client()
	if *sessionID != "" {
		var found struct {
			Matches []store.EventMatch `json:"matches"`
		}
		if err := c.query(ctx, "session.search", map[string]string{"sessionId": *sessionID, "query": positional[0]}, &found); err != nil {
			return err
		}
		return i.print(found.Matches, func(w io.Writer) error {
			for _, match := range found.Matches {
				if _, err := fmt.Fprintf(w, "%s  %s  %s\n", match.CreatedAt, match.Kind, match.Excerpt); err != nil {
					return err
				}
			}
			return nil
		})
	}
	var found struct {
		SessionIDs []string `json:"sessionIds"`
	}
	if err := c.query(ctx, "search.query", map[string]string{"query": positional[0]}, &found); err != nil {
		return err
	}
	sessions, err := listSessions(ctx, c)
	if err != nil {
		return err
	}
	return i.printSessions(slices.DeleteFunc(sessions, func(s store.Session) bool { return !slices.Contains(found.SessionIDs, s.ID) }))
}

func (i *invocation) handoffPreview(ctx context.Context, args []string) error {
	positional, err := i.parse(args, "session-id")
	if err != nil {
		return err
	}
	var preview store.HandoffPreview
	if err := i.client().query(ctx, "session.handoff.preview", sessionPayload{positional[0]}, &preview); err != nil {
		return err
	}
	return i.print(preview, func(w io.Writer) error {
		_, err := fmt.Fprintln(w, preview.Summary)
		return err
	})
}

func (i *invocation) subagent(ctx context.Context, args []string) error {
	parent := i.flags.String("parent", i.Getenv(config.SessionVariable), "parent session")
	target := i.flags.String("target", "", "agent target (the target of the parent by default)")
	title := i.flags.String("title", "", "session title")
	if len(args) == 0 || args[0] != "spawn" {
		return errors.New("expected: chaldea subagent spawn")
	}
	positional, err := i.parse(args[1:], "prompt")
	if err != nil {
		return err
	}
	if *parent == "" {
		return errors.New("--parent is required")
	}
	c, id := i.client(), rand.Text()
	if err := c.command(ctx, "session.create", map[string]string{
		"sessionId": id, "kind": string(store.KindSubagent), "parentId": *parent, "target": *target, "title": *title,
	}); err != nil {
		return err
	}
	if err := c.command(ctx, "session.prompt", map[string]string{"sessionId": id, "text": positional[0]}); err != nil {
		return fmt.Errorf("session %s was created without a prompt: %w", id, err)
	}
	return i.print(sessionPayload{id}, func(w io.Writer) error {
		_, err := fmt.Fprintln(w, id)
		return err
	})
}

func (i *invocation) artifact(ctx context.Context, args []string) error {
	kind := i.flags.String("kind", "", "widget or markdown")
	title := i.flags.String("title", "", "artifact title")
	file := i.flags.String("file", "", "file to register")
	positional, err := i.parse(args, "session-id")
	if err != nil {
		return err
	}
	if *file == "" {
		return errors.New("--file is required")
	}
	path, err := filepath.Abs(*file)
	if err != nil {
		return err
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return i.client().command(ctx, "artifact.register", map[string]string{
		"sessionId": positional[0], "kind": *kind, "title": *title, "path": path, "content": string(content),
	})
}

func (i *invocation) question(ctx context.Context, args []string) error {
	question := acp.Question{Options: []acp.QuestionOption{}}
	sessionID := i.flags.String("session", i.Getenv(config.SessionVariable), "asking session")
	i.flags.StringVar(&question.Header, "header", "", "short heading")
	i.flags.BoolVar(&question.MultiSelect, "multi", false, "accept several options")
	i.flags.BoolVar(&question.AllowCustom, "custom", false, "accept a written answer")
	i.flags.Func("option", "answer to offer (repeatable)", func(label string) error {
		question.Options = append(question.Options, acp.QuestionOption{ID: label, Label: label})
		return nil
	})
	positional, err := i.parse(args, "question")
	if err != nil {
		return err
	}
	if *sessionID == "" {
		return errors.New("--session is required")
	}
	question.Text = positional[0]
	var answer acp.QuestionOutcome
	if err := i.client().query(ctx, "question.ask", struct {
		sessionPayload
		acp.Question
	}{sessionPayload{*sessionID}, question}, &answer); err != nil {
		return err
	}
	if err := i.print(answer, func(w io.Writer) error {
		for _, line := range append(answer.SelectedIDs, answer.CustomText) {
			if line == "" {
				continue
			}
			if _, err := fmt.Fprintln(w, line); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return err
	}
	if answer.Outcome != "answered" {
		return errors.New("the question was cancelled")
	}
	return nil
}
