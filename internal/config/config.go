package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const DeviceTokenVariable = "CHALDEA_DEVICE_TOKEN"

const (
	targetsFile = "targets.json"
	mcpFile     = "mcp.json"
)

type Target struct {
	Command string            `json:"command"`
	Args    []string          `json:"args"`
	Env     map[string]string `json:"env"`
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
	return cfg, nil
}

func ChildEnviron(environ []string) []string {
	return slices.DeleteFunc(slices.Clone(environ), func(entry string) bool {
		return strings.HasPrefix(entry, DeviceTokenVariable+"=")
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
