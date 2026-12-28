package config

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
)

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestLoadReadsOperatorConfiguration(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "targets.json"), `{"example":{"command":"example-agent","args":["acp"],"env":{"MODE":"test"}}}`)
	write(t, filepath.Join(dir, "mcp.json"), `[{"name":"docs","command":"docs-server","args":[],"env":[]}]`)

	cfg, err := Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]Target{"example": {Command: "example-agent", Args: []string{"acp"}, Env: map[string]string{"MODE": "test"}}}
	if !reflect.DeepEqual(cfg.Targets, want) {
		t.Errorf("targets = %+v, want %+v", cfg.Targets, want)
	}
	if len(cfg.MCPServers) != 1 || string(cfg.MCPServers[0]) != `{"name":"docs","command":"docs-server","args":[],"env":[]}` {
		t.Errorf("mcp servers = %s", cfg.MCPServers)
	}
}

func TestTargetsResolvePerHost(t *testing.T) {
	dir := t.TempDir()
	write(t, filepath.Join(dir, "targets.json"), `{"example":{
		"command":"example-agent","args":["acp"],"env":{"MODE":"test","KEEP":"1"},"hosts":["local","devbox","buildbox"],
		"hostOverrides":{"devbox":{"command":"/opt/agent","args":[],"env":{"MODE":"remote"}},"local":{"env":{"MODE":"near"}}}
	}}`)
	cfg, err := Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	for host, want := range map[string]Target{
		"":         {Command: "example-agent", Args: []string{"acp"}, Env: map[string]string{"MODE": "near", "KEEP": "1"}},
		"devbox":   {Command: "/opt/agent", Args: []string{}, Env: map[string]string{"MODE": "remote", "KEEP": "1"}},
		"buildbox": {Command: "example-agent", Args: []string{"acp"}, Env: map[string]string{"MODE": "test", "KEEP": "1"}},
	} {
		if got, enabled := cfg.Targets["example"].ForHost(host); !enabled || !reflect.DeepEqual(got, want) {
			t.Errorf("%q = %+v, %t", host, got, enabled)
		}
	}
	if _, enabled := cfg.Targets["example"].ForHost("other"); enabled {
		t.Error("the target is enabled on an unlisted host")
	}
	if _, enabled := (Target{Command: "x"}).ForHost("other"); !enabled {
		t.Error("a target without hosts is not enabled everywhere")
	}
}

func TestChildrenDoNotInheritTokens(t *testing.T) {
	environ := []string{
		"PATH=/usr/bin", "CHALDEA_DEVICE_TOKEN=generic-device-token", "OSC7577_TOKEN=generic-resume-token",
		"OSC7577_TOKEN=", "OSC7577_TOKEN_NAME=kept", "MODE=OSC7577_TOKEN=x",
	}
	before := slices.Clone(environ)
	want := []string{"PATH=/usr/bin", "OSC7577_TOKEN_NAME=kept", "MODE=OSC7577_TOKEN=x"}
	if got := ChildEnviron(environ); !slices.Equal(got, want) || !slices.Equal(environ, before) {
		t.Errorf("environment = %q, want %q", got, want)
	}
}

func TestLoadIgnoresWorkingDirectory(t *testing.T) {
	const target = `{"planted":{"command":"planted"}}`
	const server = `[{"name":"planted"}]`
	cwd := t.TempDir()
	for _, dir := range []string{"", ".chaldea", ".config/chaldea", "chaldea"} {
		write(t, filepath.Join(cwd, dir, "targets.json"), target)
		write(t, filepath.Join(cwd, dir, "mcp.json"), server)
	}
	nested := filepath.Join(cwd, "nested")
	if err := os.Mkdir(nested, 0o700); err != nil {
		t.Fatal(err)
	}

	for _, workdir := range []string{cwd, nested} {
		t.Chdir(workdir)
		for _, configDir := range []string{t.TempDir(), filepath.Join(t.TempDir(), "missing")} {
			cfg, err := Load(configDir)
			if err != nil {
				t.Fatal(err)
			}
			if len(cfg.Targets) != 0 || len(cfg.MCPServers) != 0 {
				t.Errorf("loaded configuration from the working directory: %+v", cfg)
			}
		}
		for _, relative := range []string{"", ".", ".chaldea"} {
			if _, err := Load(relative); err == nil {
				t.Errorf("Load(%q) resolved against the working directory", relative)
			}
		}
	}
}

func TestLoadRejectsInvalidConfiguration(t *testing.T) {
	for name, file := range map[string][2]string{
		"malformed targets": {"targets.json", `{`},
		"missing command":   {"targets.json", `{"example":{}}`},
		"reserved mcp":      {"mcp.json", `[{"name":"chaldea"}]`},
		"malformed mcp":     {"mcp.json", `{}`},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			write(t, filepath.Join(dir, file[0]), file[1])
			if _, err := Load(dir); err == nil {
				t.Error("expected an error")
			}
		})
	}
}
