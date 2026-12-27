package acp

import (
	"encoding/json"
	"maps"
	"slices"
	"syscall"
	"testing"

	"github.com/shuymn/chaldea/internal/acp/acptest"
)

var example = targetKey{target: "example"}

func (f *fixture) probe(selections map[string]string) (values map[string]string, efforts []string) {
	f.t.Helper()
	encoded := map[string]json.RawMessage{}
	for id, value := range selections {
		raw, err := json.Marshal(value)
		if err != nil {
			f.t.Fatal(err)
		}
		encoded[id] = raw
	}
	info, err := f.Probe(f.t.Context(), "", "example", encoded)
	if err != nil {
		f.t.Fatal(err)
	}
	return f.offered(info)
}

func (f *fixture) offered(info TargetInfo) (values map[string]string, efforts []string) {
	f.t.Helper()
	values = map[string]string{}
	for _, raw := range info.ConfigOptions {
		var option struct {
			ID           string `json:"id"`
			CurrentValue any    `json:"currentValue"`
			Options      []struct {
				Value string `json:"value"`
			} `json:"options"`
		}
		if err := json.Unmarshal(raw, &option); err != nil {
			f.t.Fatal(err)
		}
		if text, ok := option.CurrentValue.(string); ok {
			values[option.ID] = text
		}
		if option.ID == "effort" {
			for _, choice := range option.Options {
				efforts = append(efforts, choice.Value)
			}
		}
	}
	return values, efforts
}

func (f *fixture) received(method string) int {
	f.t.Helper()
	count := 0
	for _, message := range acptest.Journal(f.t, f.journal) {
		if message.Method == method {
			count++
		}
	}
	return count
}

func TestProbeFollowsSelectionsOnOneWarmSession(t *testing.T) {
	f := openManager(t, t.TempDir())
	all := []string{"medium", "high", "persistent"}
	for _, tt := range []struct {
		name       string
		selections map[string]string
		values     map[string]string
		efforts    []string
	}{
		{"configured before the baseline is known", map[string]string{"model": "large"}, map[string]string{"model": "large", "effort": "medium"}, all[:2]},
		{"baseline", nil, map[string]string{"model": "small", "effort": "medium"}, all},
		{"effort of the baseline model", map[string]string{"effort": "persistent"}, map[string]string{"model": "small", "effort": "persistent"}, all},
		{"effort the model does not offer", map[string]string{"model": "large", "effort": "persistent"}, map[string]string{"model": "large", "effort": "medium"}, all[:2]},
		{"both selected", map[string]string{"model": "large", "effort": "high"}, map[string]string{"model": "large", "effort": "high"}, all[:2]},
		{"selection withdrawn", map[string]string{"effort": "high"}, map[string]string{"model": "small", "effort": "high"}, all},
		{"refused model", map[string]string{"model": "unavailable"}, map[string]string{"model": "small", "effort": "medium"}, all},
		{"unknown option", map[string]string{"missing": "x"}, map[string]string{"model": "small", "effort": "medium"}, all},
	} {
		values, efforts := f.probe(tt.selections)
		if !maps.Equal(values, tt.values) || !slices.Equal(efforts, tt.efforts) {
			t.Errorf("%s: got %v offering %v, want %v offering %v", tt.name, values, efforts, tt.values, tt.efforts)
		}
		values, efforts = f.offered(f.Targets()[0])
		if values["model"] != "small" || values["effort"] != "medium" || !slices.Equal(efforts, all) {
			t.Errorf("%s: baseline became %v offering %v", tt.name, values, efforts)
		}
	}
	if opened := f.received("session/new"); opened != 1 {
		t.Errorf("opened %d probe sessions", opened)
	}
}

func TestProbeRestartsAfterItsAgentExits(t *testing.T) {
	f := openManager(t, t.TempDir())
	large := map[string]string{"model": "large"}
	f.probe(large)
	if err := syscall.Kill(f.probes[example].agent.pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	if values, _ := f.probe(map[string]string{"model": "large", "effort": "high"}); values["model"] != "large" || values["effort"] != "high" {
		t.Errorf("values = %v", values)
	}
	if opened := f.received("session/new"); opened != 2 {
		t.Errorf("opened %d probe sessions", opened)
	}
}

func TestCloseStopsTheProbeAgent(t *testing.T) {
	f := openManager(t, t.TempDir())
	f.probe(nil)
	f.pid = f.probes[example].agent.pid
	f.Close()
	if !f.exited() {
		t.Errorf("agent %d still runs", f.pid)
	}
	if _, err := f.Probe(t.Context(), "", "example", map[string]json.RawMessage{"model": json.RawMessage(`"large"`)}); err == nil {
		t.Error("a closed manager started a probe")
	}
}
