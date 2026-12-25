package server

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/store"
)

const defaultMatches = 20

type answer func(context.Context) (any, error)

type Pairing struct {
	ListenURL             string `json:"listenUrl"`
	DeviceTokenConfigured bool   `json:"deviceTokenConfigured"`
	HostName              string `json:"hostName"`
}

type queryResult struct {
	Type      string `json:"type"`
	RequestID string `json:"requestId"`
	Kind      string `json:"kind"`
	Data      any    `json:"data"`
	Error     string `json:"error,omitempty"`
}

func (d *Dispatcher) publishAnswer(ctx context.Context, command Command) error {
	run, err := d.answer(ctx, command)
	if err != nil {
		return err
	}
	return d.track(func(ctx context.Context) {
		result := queryResult{Type: "query.result", RequestID: command.RequestID, Kind: command.Type}
		if data, err := run(ctx); err != nil {
			result.Error = err.Error()
		} else {
			result.Data = data
		}
		d.Hub.PublishFrame(result)
	})
}

func (d *Dispatcher) Query(ctx context.Context, command Command) (any, error) {
	run, err := d.answer(ctx, command)
	if err != nil {
		return nil, classified(err)
	}
	type result struct {
		data any
		err  error
	}
	results := make(chan result, 1)
	if err := d.track(func(stopping context.Context) {
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		defer context.AfterFunc(stopping, cancel)()
		data, err := run(ctx)
		results <- result{data, err}
	}); err != nil {
		return nil, err
	}
	answered := <-results
	return answered.data, classified(answered.err)
}

func (d *Dispatcher) track(run func(context.Context)) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := d.ctx.Err(); err != nil {
		return err
	}
	d.queries.Go(func() { run(d.ctx) })
	return nil
}

func asked[P any](command Command, prepare func(P) (answer, error)) (run answer, err error) {
	err = decoded(command, func(payload P) error {
		run, err = prepare(payload)
		return err
	})
	return run, err
}

func (d *Dispatcher) answer(ctx context.Context, command Command) (answer, error) {
	switch command.Type {
	case "session.list":
		return func(ctx context.Context) (any, error) {
			sessions, err := d.Store.Sessions(ctx)
			return map[string]any{"sessions": sessions}, err
		}, nil
	case "session.transcript":
		return asked(command, func(p struct {
			SessionID string `json:"sessionId"`
			BeforeSeq int64  `json:"beforeSeq"`
			Limit     int    `json:"limit"`
		}) (answer, error) {
			return func(ctx context.Context) (any, error) {
				return d.Manager.Transcript(ctx, p.SessionID, p.BeforeSeq, p.Limit)
			}, nil
		})
	case "session.search":
		return asked(command, func(p struct {
			SessionID string `json:"sessionId"`
			Query     string `json:"query"`
			Limit     int    `json:"limit"`
		}) (answer, error) {
			if p.Limit <= 0 {
				p.Limit = defaultMatches
			}
			return func(ctx context.Context) (any, error) {
				if _, err := d.Store.Session(ctx, p.SessionID); err != nil {
					return nil, err
				}
				matches, err := d.Store.SearchEvents(ctx, p.SessionID, p.Query, p.Limit)
				return map[string]any{"matches": matches}, err
			}, nil
		})
	case "session.handoff.preview":
		return asked(command, func(p sessionPayload) (answer, error) {
			return func(ctx context.Context) (any, error) {
				return d.Store.HandoffPreview(ctx, p.SessionID, store.HandoffBytes)
			}, nil
		})
	case "question.ask":
		return asked(command, func(p struct {
			SessionID string `json:"sessionId"`
			acp.Question
		}) (answer, error) {
			return func(ctx context.Context) (any, error) { return d.Manager.Ask(ctx, p.SessionID, p.Question) }, nil
		})
	case "artifact.read":
		return asked(command, func(p struct {
			SessionID  string `json:"sessionId"`
			ArtifactID string `json:"artifactId"`
		}) (answer, error) {
			return func(ctx context.Context) (any, error) { return d.readArtifact(ctx, p.SessionID, p.ArtifactID) }, nil
		})
	case "terminal.list":
		return asked(command, func(p sessionPayload) (answer, error) {
			return func(context.Context) (any, error) {
				terminals := d.Terminals.List()
				if p.SessionID != "" {
					terminals = d.Terminals.OfSession(p.SessionID)
				}
				return map[string]any{"terminals": terminals}, nil
			}, nil
		})
	case "pairing.info":
		return func(context.Context) (any, error) { return d.Pairing, nil }, nil
	case "discovery.repos":
		return asked(command, func(p struct {
			Host string `json:"host"`
		}) (answer, error) {
			host, err := d.Runner.Host(ctx, p.Host)
			return func(ctx context.Context) (any, error) {
				repositories, err := host.Repositories(ctx)
				return map[string]any{"repositories": repositories}, err
			}, err
		})
	case "discovery.worktrees":
		return asked(command, func(p struct {
			Host       string `json:"host"`
			Repository string `json:"repository"`
		}) (answer, error) {
			host, err := d.Runner.Host(ctx, p.Host)
			return func(ctx context.Context) (any, error) {
				worktrees, err := host.Worktrees(ctx, p.Repository)
				return map[string]any{"worktrees": worktrees}, err
			}, err
		})
	case "search.query":
		return asked(command, func(p struct {
			Query string `json:"query"`
		}) (answer, error) {
			return func(ctx context.Context) (any, error) {
				ids, err := d.Store.Search(ctx, p.Query)
				return map[string]any{"sessionIds": ids}, err
			}, nil
		})
	case "target.probe":
		return asked(command, func(p struct {
			Host          string                     `json:"host"`
			Target        string                     `json:"target"`
			ConfigOptions map[string]json.RawMessage `json:"configOptions"`
		}) (answer, error) {
			_, err := d.Runner.Host(ctx, p.Host)
			return func(ctx context.Context) (any, error) {
				return d.Manager.Probe(ctx, p.Host, p.Target, p.ConfigOptions)
			}, err
		})
	default:
		return nil, fmt.Errorf("%w: unknown type %q", ErrInvalidCommand, command.Type)
	}
}
