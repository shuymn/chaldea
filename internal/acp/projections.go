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
		var p projection
		if err := json.Unmarshal(row.Projection, &p); err != nil {
			return fmt.Errorf("projection of target %q: %w", row.Target, err)
		}
		m.cache(row.Target, row.SelectionsKey, p)
	}
	return nil
}

func (m *Manager) cache(target, key string, p projection) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if key == baselineKey || m.projections[target] == nil {
		m.projections[target] = map[string]projection{}
	}
	m.projections[target][key] = p
}

func (m *Manager) cached(target, key string) (projection, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.projections[target][key]
	return p, ok
}

func (m *Manager) followsBaseline(target string, baseline projection) bool {
	known, ok := m.cached(target, baselineKey)
	return ok && known.equal(baseline)
}

func persistProjection(tx *store.Tx, target, key string, p projection) error {
	encoded, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return tx.SaveTargetProjection(store.TargetProjection{Target: target, SelectionsKey: key, Projection: encoded})
}

func (m *Manager) rememberBaseline(target string, baseline projection) error {
	if baseline.empty() {
		return nil
	}
	return m.Store.Update(context.Background(), func(tx *store.Tx) error {
		if m.followsBaseline(target, baseline) {
			return nil
		}
		if err := tx.ClearTargetProjections(target); err != nil {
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

func (m *Manager) rememberConfigured(target string, baseline projection, key string, configured projection) error {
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
