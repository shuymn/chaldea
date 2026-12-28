package hostrunner

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/shuymn/chaldea/internal/config"
)

func TestTheTunnelTokenIsPassedOnlyThroughTheEnvironment(t *testing.T) {
	t.Setenv(config.DeviceTokenVariable, "generic-device-token")
	t.Setenv("GODEBUG", "inherited=1")
	t.Setenv("TUNNEL_TOKEN", "inherited-token")
	binary := filepath.Join(t.TempDir(), "cloud flared")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" --\nenv\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	cmd, err := Cloudflared(t.Context(), binary, "synthetic-tunnel-token")
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	arguments, environment, _ := strings.Cut(string(output), "\n--\n")
	if want := "tunnel --no-autoupdate --loglevel info --output default --metrics 127.0.0.1:0 run"; strings.ReplaceAll(arguments, "\n", " ") != want {
		t.Errorf("arguments = %q", arguments)
	}
	if strings.Contains(strings.Join(cmd.Args, " "), "synthetic-tunnel-token") {
		t.Errorf("the shell was given the token: %q", cmd.Args)
	}
	variables := strings.Split(environment, "\n")
	for _, want := range []string{"TUNNEL_TOKEN=synthetic-tunnel-token", "TUNNEL_GRACE_PERIOD=3s", "GODEBUG="} {
		if !slices.Contains(variables, want) {
			t.Errorf("the environment lacks %s", want)
		}
	}
	if strings.Contains(environment, "generic-device-token") || strings.Contains(environment, "inherited-token") {
		t.Errorf("environment = %s", environment)
	}
}
