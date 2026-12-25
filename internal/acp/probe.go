package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"github.com/shuymn/chaldea/internal/config"
)

type probe struct {
	manager  *Manager
	targetID string
	target   config.Target
	turn     chan struct{}

	agent        *agent
	acpSessionID string
	baseline     projection
	current      projection
}

func newProbe(m *Manager, targetID string, target config.Target) *probe {
	return &probe{manager: m, targetID: targetID, target: target, turn: make(chan struct{}, 1)}
}

func (m *Manager) Probe(ctx context.Context, targetID string, configOptions map[string]json.RawMessage) (TargetInfo, error) {
	p, ok := m.probes[targetID]
	if !ok {
		return TargetInfo{}, fmt.Errorf("%w: unknown target %q", ErrInvalid, targetID)
	}
	if err := validateSelections(configOptions); err != nil {
		return TargetInfo{}, err
	}
	if len(configOptions) == 0 {
		if baseline, ok := m.remembered(targetID); ok {
			return newTargetInfo(targetID, baseline), nil
		}
	}
	projected, err := p.project(ctx, configOptions)
	if err != nil {
		return TargetInfo{}, err
	}
	return newTargetInfo(targetID, projected), nil
}

func (p *probe) project(ctx context.Context, selections map[string]json.RawMessage) (projection, error) {
	ctx, cancel := context.WithTimeout(ctx, startTimeout)
	defer cancel()
	defer context.AfterFunc(p.manager.ctx, cancel)()
	select {
	case p.turn <- struct{}{}:
		defer func() { <-p.turn }()
	case <-ctx.Done():
		return projection{}, context.Cause(ctx)
	}
	if err := context.Cause(p.manager.ctx); err != nil {
		return projection{}, err
	}

	warm := p.agent != nil && p.agent.alive()
	projected, err := p.configure(ctx, selections)
	if warm && err != nil && ctx.Err() == nil && !p.agent.alive() {
		projected, err = p.configure(ctx, selections)
	}
	if err != nil {
		p.stop()
	}
	return projected, err
}

func (p *probe) configure(ctx context.Context, selections map[string]json.RawMessage) (projection, error) {
	if p.agent == nil || !p.agent.alive() {
		if err := p.open(ctx); err != nil {
			return projection{}, err
		}
	}
	if len(selections) == 0 {
		return p.baseline, nil
	}
	for _, wanted := range []map[string]json.RawMessage{p.baseline.values(), selections} {
		if err := p.apply(ctx, wanted); err != nil {
			return projection{}, err
		}
	}
	return p.current, nil
}

func (p *probe) open(ctx context.Context) error {
	p.stop()
	if err := os.MkdirAll(p.manager.ScratchDir, 0o700); err != nil {
		return err
	}
	a, err := startAgent(ctx, p.target, p.manager.ScratchDir, silentHandler{})
	if err != nil {
		return err
	}
	p.agent = a
	params, err := a.capabilities.sessionParams(p.manager.ScratchDir, nil, p.manager.MCPServers)
	if err != nil {
		return err
	}
	var response json.RawMessage
	if err := a.call(ctx, "session/new", params, keep(&response)); err != nil {
		return err
	}
	opened, err := decodeOpenedSession(response)
	if err != nil {
		return err
	}
	p.acpSessionID, p.baseline, p.current = opened.SessionID, opened.projection, opened.projection
	p.manager.remember(p.targetID, p.baseline)
	return nil
}

func (p *probe) apply(ctx context.Context, selections map[string]json.RawMessage) error {
	cfg := SessionConfig{Selections: selections}
	cfg.project(p.current)
	attempted := map[string]bool{}
	for {
		wanted, ok := cfg.next(attempted)
		if !ok {
			return nil
		}
		attempted[wanted.configID] = true
		method, params := wanted.request(p.acpSessionID)
		var response json.RawMessage
		if err := p.agent.call(ctx, method, params, keep(&response)); refused(err) {
			continue
		} else if err != nil {
			return err
		}
		var update projection
		if err := json.Unmarshal(response, &update); err != nil {
			return err
		}
		cfg.project(projection{ConfigOptions: update.ConfigOptions})
		p.current.ConfigOptions = cfg.ConfigOptions
	}
}

func (p *probe) stop() {
	if p.agent != nil {
		p.agent.stop()
		p.agent = nil
	}
}

func (p *probe) shutdown() {
	p.turn <- struct{}{}
	defer func() { <-p.turn }()
	p.stop()
}

func keep(response *json.RawMessage) func(json.RawMessage) error {
	return func(raw json.RawMessage) error {
		*response = raw
		return nil
	}
}

type openedSession struct {
	SessionID string `json:"sessionId"`
	projection
}

func decodeOpenedSession(raw json.RawMessage) (openedSession, error) {
	var opened openedSession
	if err := json.Unmarshal(raw, &opened); err != nil {
		return opened, err
	}
	if opened.SessionID == "" {
		return opened, errors.New("agent returned no session id")
	}
	return opened, nil
}

type silentHandler struct{}

func (silentHandler) notification(string, json.RawMessage) error { return nil }

func (silentHandler) request(c *conn, id json.RawMessage, method string, _ json.RawMessage) error {
	return c.reject(id, codeMethodNotFound, "method not found: "+method)
}
