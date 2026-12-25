package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"reflect"

	"github.com/shuymn/chaldea/internal/store"
)

const baselineKey = ""

type targetKey struct {
	host   string
	target string
}

func selectionsKey(selections map[string]json.RawMessage) (string, error) {
	values := map[string]any{}
	for id, raw := range selections {
		if value := scalar(raw); id != "" && value != nil {
			values[id] = value
		}
	}
	if len(values) == 0 {
		return baselineKey, nil
	}
	encoded, err := json.Marshal(values)
	return string(encoded), err
}

func (p projection) empty() bool { return len(p.ConfigOptions) == 0 && p.Modes == nil }

func (p projection) equal(other projection) bool {
	canonical, err := p.canonical()
	if err != nil {
		return false
	}
	otherCanonical, err := other.canonical()
	return err == nil && reflect.DeepEqual(canonical, otherCanonical)
}

func (p projection) canonical() (value any, err error) {
	encoded, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	err = json.Unmarshal(encoded, &value)
	return value, err
}

func (p projection) honours(selections map[string]json.RawMessage) bool {
	cfg := SessionConfig{Selections: maps.Clone(selections)}
	cfg.project(p)
	cfg.pruneUnoffered()
	_, outstanding := cfg.next(nil)
	return !outstanding
}

func (m *Manager) hydrate(ctx context.Context) error {
	stored, err := m.Store.TargetProjections(ctx)
	if err != nil {
		return err
	}
	for _, row := range stored {
		if _, configured := m.Options.Targets[row.Target]; !configured {
			continue
		}
		key := targetKey{row.Host, row.Target}
		var p projection
		if err := json.Unmarshal(row.Projection, &p); err != nil {
			return fmt.Errorf("projection of target %q: %w", row.Target, err)
		}
		m.cache(key, row.SelectionsKey, p)
	}
	return nil
}

func (m *Manager) cache(target targetKey, key string, p projection) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if key == baselineKey || m.projections[target] == nil {
		m.projections[target] = map[string]projection{}
	}
	m.projections[target][key] = p
}

func (m *Manager) cached(target targetKey, key string) (projection, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.projections[target][key]
	return p, ok
}

func (m *Manager) followsBaseline(target targetKey, baseline projection) bool {
	known, ok := m.cached(target, baselineKey)
	return ok && known.equal(baseline)
}

func persistProjection(tx *store.Tx, target targetKey, key string, p projection) error {
	encoded, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return tx.SaveTargetProjection(store.TargetProjection{
		Host: target.host, Target: target.target, SelectionsKey: key, Projection: encoded,
	})
}

func (m *Manager) rememberBaseline(target targetKey, baseline projection) error {
	if baseline.empty() {
		return nil
	}
	return m.Store.Update(context.Background(), func(tx *store.Tx) error {
		if m.followsBaseline(target, baseline) {
			return nil
		}
		if err := tx.ClearTargetProjections(target.host, target.target); err != nil {
			return err
		}
		if err := persistProjection(tx, target, baselineKey, baseline); err != nil {
			return err
		}
		if err := tx.Append(store.NewEvent{Kind: store.TargetUpdated, Payload: newTargetInfo(target, baseline)}); err != nil {
			return err
		}
		m.cache(target, baselineKey, baseline)
		return nil
	})
}

func (m *Manager) rememberConfigured(target targetKey, baseline projection, key string, configured projection) error {
	return m.Store.Update(context.Background(), func(tx *store.Tx) error {
		if !m.followsBaseline(target, baseline) {
			return nil
		}
		if err := persistProjection(tx, target, key, configured); err != nil {
			return err
		}
		m.cache(target, key, configured)
		return nil
	})
}

func (m *Manager) ForgetHost(host string) error {
	m.mu.Lock()
	var retired []*probe
	for key, p := range m.probes {
		if key.host == host {
			retired = append(retired, p)
			delete(m.probes, key)
		}
	}
	m.mu.Unlock()
	for _, p := range retired {
		p.retired.Store(true)
		m.spawn(p.shutdown)
	}
	return m.Store.Update(context.Background(), func(tx *store.Tx) error {
		m.mu.Lock()
		maps.DeleteFunc(m.projections, func(key targetKey, _ map[string]projection) bool { return key.host == host })
		m.mu.Unlock()
		return tx.ClearHostProjections(host)
	})
}
