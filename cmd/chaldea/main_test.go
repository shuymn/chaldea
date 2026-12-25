package main

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestParseOptions(t *testing.T) {
	home := t.TempDir()
	env := map[string]string{
		"CHALDEA_DATA_DIR":     filepath.Join(home, "env-data"),
		"CHALDEA_CONFIG_DIR":   filepath.Join(home, "env-config"),
		"CHALDEA_DEVICE_TOKEN": "env-token",
	}
	for _, tt := range []struct {
		name string
		args []string
		env  map[string]string
		want options
	}{
		{"defaults", nil, nil, options{"127.0.0.1:0", filepath.Join(home, ".local/share/chaldea"), filepath.Join(home, ".config/chaldea"), ""}},
		{"environment", nil, env, options{"127.0.0.1:0", filepath.Join(home, "env-data"), filepath.Join(home, "env-config"), "env-token"}},
		{"flags win", []string{"--listen", "[::1]:0", "--data-dir", "/workspace/data", "--config-dir", "/workspace/config", "--device-token", "flag-token"}, env, options{"[::1]:0", "/workspace/data", "/workspace/config", "flag-token"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseOptions(tt.args, func(name string) string { return tt.env[name] }, home, io.Discard)
			if err != nil || got != tt.want {
				t.Errorf("got %+v, %v; want %+v", got, err, tt.want)
			}
		})
	}
}

func TestHelpHidesDeviceToken(t *testing.T) {
	var usage strings.Builder
	_, err := parseOptions([]string{"--help"}, func(string) string { return "environment-value" }, t.TempDir(), &usage)
	if err == nil || strings.Contains(usage.String(), `CHALDEA_DEVICE_TOKEN) (default`) {
		t.Errorf("err = %v, usage = %s", err, usage.String())
	}
}

func TestRunServesEmbeddedAppAndShutsDown(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	reader, writer := io.Pipe()
	done := make(chan error, 1)
	opts := options{listen: "127.0.0.1:0", dataDir: t.TempDir(), configDir: t.TempDir()}
	go func() {
		err := run(ctx, opts, writer)
		writer.CloseWithError(io.EOF)
		done <- err
	}()

	line, err := bufio.NewReader(reader).ReadString('\n')
	if err != nil {
		t.Fatalf("no address: %v", <-done)
	}
	address := strings.TrimSpace(line)
	if !regexp.MustCompile(`^http://127\.0\.0\.1:\d+/_cap_[0-9a-f]{32}/$`).MatchString(address) {
		t.Fatalf("address = %q", address)
	}

	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	get := func(target string) (int, string, string) {
		t.Helper()
		response, err := client.Get(target)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, string(body), response.Request.URL.String()
	}

	if status, body, _ := get(address); status != 200 || !strings.Contains(body, `data-color-scheme="dark"`) {
		t.Errorf("app = %d %s", status, body)
	}
	if status, _, final := get(strings.TrimSuffix(address, "/")); status != 200 || final != address {
		t.Errorf("without slash = %d %s", status, final)
	}
	root, err := url.Parse(address)
	if err != nil {
		t.Fatal(err)
	}
	root.Path = "/"
	if status, _, _ := get(root.String()); status != 401 {
		t.Errorf("anonymous = %d", status)
	}

	cancel()
	if err := <-done; err != nil {
		t.Errorf("shutdown: %v", err)
	}
}
