package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/cli"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const waitTimeout = 30 * time.Second

func TestMain(m *testing.M) { acptest.Main(m) }

type daemon struct {
	t       *testing.T
	dataDir string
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
		err := run(ctx, options{listen: "127.0.0.1:0", dataDir: dataDir, configDir: configDir, deviceToken: "generic-device-token"}, writer)
		writer.CloseWithError(io.EOF)
		done <- err
	}()
	line, err := bufio.NewReader(reader).ReadString('\n')
	if err != nil {
		t.Fatalf("no address: %v", <-done)
	}
	stopped := false
	d := &daemon{t: t, dataDir: dataDir, address: strings.TrimSpace(line)}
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

func (d *daemon) try(args ...string) (string, error) {
	var stdout bytes.Buffer
	err := cli.Run(d.t.Context(), args, cli.Environment{
		Getenv: func(string) string { return "" }, DataDir: d.dataDir, Stdout: &stdout, Stderr: io.Discard,
	})
	return stdout.String(), err
}

func (d *daemon) cli(args ...string) string {
	d.t.Helper()
	output, err := d.try(args...)
	if err != nil {
		d.t.Fatalf("chaldea %s: %v", strings.Join(args, " "), err)
	}
	return output
}

func (d *daemon) decode(target any, args ...string) {
	d.t.Helper()
	if err := json.Unmarshal([]byte(d.cli(append(args, "--json")...)), target); err != nil {
		d.t.Fatal(err)
	}
}

func (d *daemon) post(kind string, payload any) int {
	d.t.Helper()
	body, err := json.Marshal(map[string]any{"requestId": d.t.Name() + kind, "type": kind, "payload": payload})
	if err != nil {
		d.t.Fatal(err)
	}
	request, err := http.NewRequest("POST", d.address+"api/commands", bytes.NewReader(body))
	if err != nil {
		d.t.Fatal(err)
	}
	request.Header.Set("Origin", strings.TrimSuffix(d.address[:strings.Index(d.address, "/_cap_")], "/"))
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		d.t.Fatal(err)
	}
	response.Body.Close()
	return response.StatusCode
}

func (d *daemon) transcriptUntil(id, wanted string) string {
	d.t.Helper()
	for deadline := time.Now().Add(waitTimeout); ; time.Sleep(5 * time.Millisecond) {
		output := d.cli("transcript", id)
		if strings.Contains(output, wanted) {
			return output
		}
		if time.Now().After(deadline) {
			d.t.Fatalf("%q did not appear in %s", wanted, output)
		}
	}
}

func TestCommandLineDrivesTheDaemon(t *testing.T) {
	d := startDaemon(t, t.TempDir())
	if status := d.post("session.create", map[string]string{"sessionId": "main-1", "target": "example", "title": "Resize work"}); status != http.StatusAccepted {
		t.Fatalf("create = %d", status)
	}
	if output := d.cli("sessions"); !strings.Contains(output, "main-1") || !strings.Contains(output, "Resize work") {
		t.Errorf("sessions = %s", output)
	}
	d.cli("send", "main-1", "remember the walrus")
	d.transcriptUntil("main-1", "Assistant:\necho: remember the walrus")
	d.cli("send", "main-1", "--queue", "--", "--second")
	d.transcriptUntil("main-1", "echo: --second")
	d.cli("send", "main-1", "third", "--steer")
	d.transcriptUntil("main-1", "echo: third")

	var recent acp.Transcript
	d.decode(&recent, "transcript", "main-1", "--turns", "1")
	if !recent.HasEarlier || strings.Contains(string(recent.Events[1].Payload), "walrus") {
		t.Errorf("recent = %+v", recent)
	}
	var sessions []store.Session
	if d.decode(&sessions, "search", "walrus"); len(sessions) != 1 || sessions[0].ID != "main-1" {
		t.Errorf("found = %+v", sessions)
	}
	var matches []store.EventMatch
	if d.decode(&matches, "search", "walrus", "--session", "main-1"); len(matches) == 0 || !strings.Contains(matches[0].Excerpt, "walrus") {
		t.Errorf("matches = %+v", matches)
	}
	if output := d.cli("search", "--session=main-1", "walrus"); !strings.Contains(output, "acp/user.message  remember the walrus") {
		t.Errorf("search = %s", output)
	}
	if preview := d.cli("handoff-preview", "main-1"); !strings.Contains(preview, "User:\nremember the walrus") || !strings.Contains(preview, "chaldea transcript main-1") {
		t.Errorf("preview = %s", preview)
	}

	child := strings.TrimSpace(d.cli("subagent", "spawn", "--parent", "main-1", "--title", "Child", "count the files"))
	d.transcriptUntil(child, "echo: count the files")
	d.decode(&sessions, "sessions")
	for _, session := range sessions {
		if session.ID == child && (session.ParentID != "main-1" || session.Kind != store.KindSubagent || session.Title != "Child" || session.Target != "example") {
			t.Errorf("child = %+v", session)
		}
	}

	file := filepath.Join(t.TempDir(), "latency.html")
	if err := os.WriteFile(file, []byte("<p>latency</p>"), 0o600); err != nil {
		t.Fatal(err)
	}
	d.cli("artifact", "main-1", "--kind", "widget", "--title", "Latency Widget", "--file", file)
	d.transcriptUntil("main-1", "Artifact: Latency Widget ("+file+")")

	answers := make(chan string, 1)
	go func() {
		output, err := d.try("question", "--session", "main-1", "--option", "Yes", "--option", "No", "Proceed?")
		if err != nil {
			t.Error(err)
		}
		answers <- output
	}()
	var questionID string
	for deadline := time.Now().Add(waitTimeout); questionID == ""; {
		if time.Now().After(deadline) {
			t.Fatal("the question was not recorded")
		}
		var transcript acp.Transcript
		d.decode(&transcript, "transcript", "main-1")
		for _, event := range transcript.Events {
			var asked struct {
				QuestionID string `json:"questionId"`
			}
			if event.Kind == store.QuestionRequested && json.Unmarshal(event.Payload, &asked) == nil {
				questionID = asked.QuestionID
			}
		}
	}
	if status := d.post("question.respond", map[string]any{"sessionId": "main-1", "questionId": questionID, "selectedIds": []string{"Yes"}}); status != http.StatusAccepted {
		t.Errorf("respond = %d", status)
	}
	if answer := <-answers; answer != "Yes\n" {
		t.Errorf("answer = %q", answer)
	}

	for _, args := range [][]string{
		{"unknown"}, {"transcript"}, {"transcript", "missing"}, {"send", "main-1"}, {"send", "main-1", "x", "--steer", "--queue"},
		{"subagent", "spawn", "x"}, {"subagent"}, {"artifact", "main-1", "--kind", "widget", "--title", "x"}, {"sessions", "--socket", "/workspace/missing.sock"},
	} {
		if output, err := d.try(args...); err == nil {
			t.Errorf("chaldea %v = %q", args, output)
		}
	}
	if output := d.cli("version"); output != "chaldea "+config.Version+"\n" {
		t.Errorf("version = %q", output)
	}
	if output := d.cli("help"); !strings.Contains(output, "handoff-preview") {
		t.Errorf("help = %q", output)
	}
}

func TestSocketRoundTripIsFast(t *testing.T) {
	d := startDaemon(t, t.TempDir())
	d.cli("sessions")
	fastest := waitTimeout
	for range 50 {
		started := time.Now()
		d.cli("sessions")
		fastest = min(fastest, time.Since(started))
	}
	t.Logf("round trip = %s", fastest)
	if fastest >= 20*time.Millisecond {
		t.Errorf("round trip = %s", fastest)
	}
}

func TestSocketFollowsTheDaemon(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), strings.Repeat("deep-", 20))
	socket := filepath.Join(dataDir, cli.SocketName)
	first := startDaemon(t, dataDir)
	info, err := os.Lstat(socket)
	if err != nil || info.Mode().Type() != os.ModeSocket || info.Mode().Perm() != 0o600 {
		t.Fatalf("socket = %v, %v", info, err)
	}
	first.cli("sessions")
	err = run(t.Context(), options{listen: "127.0.0.1:0", dataDir: dataDir, configDir: t.TempDir()}, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "another daemon") {
		t.Errorf("second daemon = %v", err)
	}
	first.cli("sessions")
	first.stop()
	if _, err := os.Lstat(socket); !os.IsNotExist(err) {
		t.Errorf("socket after shutdown = %v", err)
	}
	if _, err := first.try("sessions"); err == nil || !strings.Contains(err.Error(), "no daemon is listening") {
		t.Errorf("without a daemon = %v", err)
	}
	startDaemon(t, dataDir).cli("sessions")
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
	<-started
	(&daemon{t: t, dataDir: dataDir}).cli("sessions")
	cancel()
	if err := <-finished; err != nil {
		t.Errorf("shutdown: %v", err)
	}
	startDaemon(t, dataDir).cli("sessions")
}

func TestShutdownEndsPendingQuestions(t *testing.T) {
	d := startDaemon(t, t.TempDir())
	if status := d.post("session.create", map[string]string{"sessionId": "main-1", "target": "example"}); status != http.StatusAccepted {
		t.Fatalf("create = %d", status)
	}
	asked := make(chan error, 1)
	go func() {
		_, err := d.try("question", "--session", "main-1", "--custom", "Name?")
		asked <- err
	}()
	for !strings.Contains(d.cli("transcript", "main-1", "--json"), "Name?") {
		time.Sleep(time.Millisecond)
	}
	started := time.Now()
	d.stop()
	if err := <-asked; err == nil || time.Since(started) > shutdownTimeout/2 {
		t.Errorf("question ended with %v after %s", err, time.Since(started))
	}
}
