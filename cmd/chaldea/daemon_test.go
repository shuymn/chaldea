package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const waitTimeout = 30 * time.Second

func TestMain(m *testing.M) { acptest.Main(m) }

type daemon struct {
	t       *testing.T
	address string
	stop    func()
}

func startDaemon(t *testing.T, dataDir string) *daemon {
	t.Helper()
	configDir := t.TempDir()
	targets, err := json.Marshal(map[string]config.Target{"example": acptest.Target(t, "", acptest.LoadUnsupported)})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(configDir, "targets.json"), targets, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	reader, writer := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := run(ctx, options{listen: "127.0.0.1:0", dataDir: dataDir, configDir: configDir}, writer)
		writer.CloseWithError(io.EOF)
		done <- err
	}()
	line, err := bufio.NewReader(reader).ReadString('\n')
	if err != nil {
		t.Fatalf("no address: %v", <-done)
	}
	stopped := false
	d := &daemon{t: t, address: strings.TrimSpace(line)}
	d.stop = func() {
		if stopped {
			return
		}
		stopped = true
		cancel()
		if err := <-done; err != nil {
			t.Errorf("shutdown: %v", err)
		}
	}
	t.Cleanup(d.stop)
	return d
}

func (d *daemon) post(path string, body, result any) {
	d.t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		d.t.Fatal(err)
	}
	address, err := url.Parse(d.address)
	if err != nil {
		d.t.Fatal(err)
	}
	request, err := http.NewRequest(http.MethodPost, d.address+path, bytes.NewReader(encoded))
	if err != nil {
		d.t.Fatal(err)
	}
	request.Header.Set("Origin", "http://"+address.Host)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		d.t.Fatal(err)
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil || response.StatusCode >= http.StatusBadRequest {
		d.t.Fatalf("%s = %d %s, %v", path, response.StatusCode, content, err)
	}
	if err := json.Unmarshal(content, result); err != nil {
		d.t.Fatal(err)
	}
}

func (d *daemon) command(kind string, payload any) {
	d.t.Helper()
	d.post("api/commands", map[string]any{"requestId": kind, "type": kind, "payload": payload}, &struct{}{})
}

func (d *daemon) sessions() []store.Session {
	d.t.Helper()
	var answer struct {
		Data struct {
			Sessions []store.Session `json:"sessions"`
		} `json:"data"`
	}
	d.post("api/queries", map[string]any{"type": "session.list"}, &answer)
	return answer.Data.Sessions
}

func TestSimultaneousDaemonsShareNoDataDirectory(t *testing.T) {
	dataDir := t.TempDir()
	const attempts = 8
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	started := make(chan string, attempts)
	finished := make(chan error, attempts)
	for range attempts {
		configDir := t.TempDir()
		reader, writer := io.Pipe()
		go func() {
			err := run(ctx, options{listen: "127.0.0.1:0", dataDir: dataDir, configDir: configDir}, writer)
			writer.CloseWithError(io.EOF)
			finished <- err
		}()
		go func() {
			if line, err := bufio.NewReader(reader).ReadString('\n'); err == nil {
				started <- line
			}
		}()
	}
	for range attempts - 1 {
		if err := <-finished; err == nil || !strings.Contains(err.Error(), "another daemon") {
			t.Errorf("a losing daemon ended with %v", err)
		}
	}
	winner := &daemon{t: t, address: strings.TrimSpace(<-started)}
	if sessions := winner.sessions(); len(sessions) != 0 {
		t.Errorf("sessions = %+v", sessions)
	}
	cancel()
	if err := <-finished; err != nil {
		t.Errorf("shutdown: %v", err)
	}
	startDaemon(t, dataDir).sessions()
	entries, err := filepath.Glob(filepath.Join(dataDir, "*"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if name := filepath.Base(entry); name == "bin" || strings.HasSuffix(name, ".sock") {
			t.Errorf("the data directory contains %s", name)
		}
	}
}

func TestShutdownEndsBlockedToolCalls(t *testing.T) {
	d := startDaemon(t, t.TempDir())
	d.command("session.create", map[string]string{"sessionId": "main-1", "target": "example"})
	d.command("session.prompt", map[string]string{"sessionId": "main-1", "text": `tool subagent_spawn {"prompt":"wait","title":"Blocked child"}`})
	for deadline, working := time.Now().Add(waitTimeout), false; !working; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("no subagent is working")
		}
		for _, session := range d.sessions() {
			working = working || session.Title == "Blocked child" && session.Status == store.StatusWorking
		}
	}
	started := time.Now()
	d.stop()
	if elapsed := time.Since(started); elapsed > shutdownTimeout {
		t.Errorf("shutdown took %s", elapsed)
	}
}
