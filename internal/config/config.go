package config

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const (
	Version = "0.1.0"

	DeviceTokenVariable = "CHALDEA_DEVICE_TOKEN"
	SocketVariable      = "CHALDEA_SOCKET"
	SessionVariable     = "CHALDEA_SESSION_ID"
)

const (
	LocalHostAlias = "local"
	MCPServerName  = "chaldea"
)

const (
	targetsFile = "targets.json"
	mcpFile     = "mcp.json"
)

type Target struct {
	Command string            `json:"command"`
	Args    []string          `json:"args"`
	Env     map[string]string `json:"env"`

	Hosts         []string                  `json:"hosts,omitempty"`
	HostOverrides map[string]TargetOverride `json:"hostOverrides,omitempty"`
}

type TargetOverride struct {
	Command string            `json:"command,omitempty"`
	Args    []string          `json:"args,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
}

func (t Target) ForHost(hostID string) (Target, bool) {
	alias := cmp.Or(hostID, LocalHostAlias)
	if len(t.Hosts) > 0 && !slices.Contains(t.Hosts, alias) {
		return Target{}, false
	}
	resolved := Target{Command: t.Command, Args: t.Args, Env: t.Env}
	override, overridden := t.HostOverrides[alias]
	if !overridden {
		return resolved, true
	}
	resolved.Command = cmp.Or(override.Command, t.Command)
	if override.Args != nil {
		resolved.Args = override.Args
	}
	resolved.Env = map[string]string{}
	maps.Copy(resolved.Env, t.Env)
	maps.Copy(resolved.Env, override.Env)
	return resolved, true
}

type Config struct {
	Targets    map[string]Target
	MCPServers []json.RawMessage
}

func Load(configDir string) (Config, error) {
	if !filepath.IsAbs(configDir) {
		return Config{}, fmt.Errorf("config directory must be absolute: %q", configDir)
	}
	cfg := Config{Targets: map[string]Target{}, MCPServers: []json.RawMessage{}}
	if err := readJSON(filepath.Join(configDir, targetsFile), &cfg.Targets); err != nil {
		return Config{}, err
	}
	for name, target := range cfg.Targets {
		if target.Command == "" {
			return Config{}, fmt.Errorf("%s: target %q has no command", targetsFile, name)
		}
	}
	if err := readJSON(filepath.Join(configDir, mcpFile), &cfg.MCPServers); err != nil {
		return Config{}, err
	}
	for _, raw := range cfg.MCPServers {
		var server struct {
			Name string `json:"name"`
		}
		if json.Unmarshal(raw, &server) == nil && server.Name == MCPServerName {
			return Config{}, fmt.Errorf("%s: the server name %q is reserved", mcpFile, MCPServerName)
		}
	}
	return cfg, nil
}

func ChildEnviron(environ []string) []string { return without(environ, DeviceTokenVariable) }

func IsolatedEnviron(environ []string) []string {
	return without(environ, DeviceTokenVariable, SocketVariable, SessionVariable)
}

func without(environ []string, names ...string) []string {
	return slices.DeleteFunc(slices.Clone(environ), func(entry string) bool {
		name, _, _ := strings.Cut(entry, "=")
		return slices.Contains(names, name)
	})
}

func readJSON(path string, dst any) error {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return fmt.Errorf("parse %s: %w", filepath.Base(path), err)
	}
	return nil
}
