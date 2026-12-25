package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
)

var errRetired = errors.New("host changed while its target was probed")

type probe struct {
	manager *Manager
	key     targetKey
	target  config.Target
	turn    chan struct{}
	idle    *time.Timer
	retired atomic.Bool

	agent        *agent
	acpSessionID string
	baseline     projection
	current      projection
}

func (m *Manager) probe(key targetKey) (*probe, error) {
	target, ok := m.Options.Targets[key.target]
	if !ok {
		return nil, fmt.Errorf("%w: unknown target %q", ErrInvalid, key.target)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, errStopped
	}
	p, ok := m.probes[key]
	if !ok {
		p = &probe{manager: m, key: key, target: target, turn: make(chan struct{}, 1)}
		m.probes[key] = p
	}
	return p, nil
}

func (m *Manager) Probe(ctx context.Context, host, target string, configOptions map[string]json.RawMessage) (TargetInfo, error) {
	key := targetKey{host, target}
	p, err := m.probe(key)
	if err != nil {
		return TargetInfo{}, err
	}
	if err := validateSelections(configOptions); err != nil {
		return TargetInfo{}, err
	}
	projected, err := p.project(ctx, configOptions)
	if err != nil {
		return TargetInfo{}, err
	}
	return newTargetInfo(key, projected), nil
}

func (p *probe) project(ctx context.Context, selections map[string]json.RawMessage) (projection, error) {
	key, err := selectionsKey(selections)
	if err != nil {
		return projection{}, err
	}
	if cached, ok := p.manager.cached(p.key, key); ok {
		return cached, nil
	}
	return p.consult(ctx, key, selections)
}

func (p *probe) refresh(ctx context.Context) error {
	_, err := p.consult(ctx, baselineKey, nil)
	return err
}

func (p *probe) consult(ctx context.Context, key string, selections map[string]json.RawMessage) (projection, error) {
	ctx, cancel := context.WithTimeout(ctx, startTimeout)
	defer cancel()
	defer context.AfterFunc(p.manager.ctx, cancel)()
	select {
	case p.turn <- struct{}{}:
		defer p.rest()
	case <-ctx.Done():
		return projection{}, context.Cause(ctx)
	}
	if err := context.Cause(p.manager.ctx); err != nil {
		return projection{}, err
	}

	if p.idle != nil {
		p.idle.Stop()
	}
	warm := p.agent != nil && p.agent.alive()
	projected, err := p.configure(ctx, key, selections)
	if warm && err != nil && ctx.Err() == nil {
		p.stop()
		projected, err = p.configure(ctx, key, selections)
	}
	if err != nil {
		p.stop()
	}
	return projected, err
}

func (p *probe) rest() {
	if p.agent != nil {
		p.idle = time.AfterFunc(p.manager.probeIdleTTL, p.reap)
	}
	<-p.turn
}

func (p *probe) reap() {
	select {
	case p.turn <- struct{}{}:
		defer func() { <-p.turn }()
		p.stop()
	default:
	}
}

func (p *probe) configure(ctx context.Context, key string, selections map[string]json.RawMessage) (projection, error) {
	if p.agent == nil || !p.agent.alive() {
		if err := p.open(ctx); err != nil {
			return projection{}, err
		}
	}
	if key == baselineKey {
		return p.baseline, nil
	}
	if cached, ok := p.manager.cached(p.key, key); ok {
		return cached, nil
	}
	for _, wanted := range []map[string]json.RawMessage{p.baseline.values(), selections} {
		if err := p.apply(ctx, wanted); err != nil {
			return projection{}, err
		}
	}
	if !p.current.honours(selections) {
		return p.current, nil
	}
	return p.current, p.manager.rememberConfigured(p.key, p.baseline, key, p.current)
}

func (p *probe) open(ctx context.Context) error {
	p.stop()
	host, err := p.manager.Runner.Host(ctx, p.key.host)
	if err != nil {
		return err
	}
	scratch, err := host.Scratch(ctx)
	if err != nil {
		return err
	}
	cmd, err := host.Agent(hostrunner.Process{Cwd: scratch, Target: p.target})
	if err != nil {
		return err
	}
	a, err := startAgent(ctx, cmd, silentHandler{})
	if err != nil {
		return err
	}
	p.agent = a
	params, err := a.capabilities.sessionParams(scratch, nil, p.manager.MCPServers)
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
	if p.retired.Load() {
		return errRetired
	}
	return p.manager.rememberBaseline(p.key, p.baseline)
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
	if p.idle != nil {
		p.idle.Stop()
	}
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
