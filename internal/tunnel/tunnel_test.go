package tunnel

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/hostrunner"
)

const (
	modeVariable    = "CHALDEA_FAKE_CLOUDFLARED"
	journalVariable = "CHALDEA_FAKE_JOURNAL"
	ownerVariable   = "CHALDEA_FAKE_OWNER"

	testToken   = "synthetic-tunnel-token"
	waitTimeout = 30 * time.Second
	never       = time.Hour
)

func TestMain(m *testing.M) {
	switch {
	case len(os.Args) > 1 && os.Args[1] == "tunnel":
		os.Exit(fakeCloudflared(os.Getenv(modeVariable)))
	case os.Getenv(ownerVariable) != "":
		New(Options{DataDir: os.Getenv(ownerVariable), Token: testToken, Command: hostrunner.Cloudflared}).Run(context.Background())
	default:
		os.Exit(m.Run())
	}
}

type launch struct {
	PID   int
	Args  []string
	Token string
}

func fakeCloudflared(mode string) int {
	terminated := make(chan os.Signal, 1)
	signal.Notify(terminated, syscall.SIGTERM)
	status := http.StatusOK
	if mode == "unready" {
		status = http.StatusServiceUnavailable
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 2
	}
	go http.Serve(listener, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ready" {
			w.WriteHeader(status)
		}
	}))
	if mode != "silent" {
		fmt.Fprintf(os.Stderr, "2026-01-01T00:00:00Z INF Starting metrics server on %s/metrics\n", listener.Addr())
	}
	if mode != "unready" && mode != "silent" && mode != "crash" {
		fmt.Fprintln(os.Stderr, "2026-01-01T00:00:00Z INF Registered tunnel connection connIndex=0")
	}
	fmt.Fprintf(os.Stderr, "2026-01-01T00:00:00Z ERR synthetic problem token=%s\n", os.Getenv("TUNNEL_TOKEN"))

	journal := os.Getenv(journalVariable)
	content, err := json.Marshal(launch{PID: os.Getpid(), Args: os.Args[1:], Token: os.Getenv("TUNNEL_TOKEN")})
	if err != nil {
		return 2
	}
	file, err := os.OpenFile(filepath.Join(journal, "launches"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return 2
	}
	file.Write(append(content, '\n'))
	file.Close()

	if mode == "crash" || mode == "flaky" {
		return 1
	}
	for range terminated {
		if mode != "stubborn" {
			break
		}
	}
	if os.WriteFile(filepath.Join(journal, "stopped"), nil, 0o600) != nil {
		return 2
	}
	return 0
}

type logs struct {
	mu      sync.Mutex
	content bytes.Buffer
}

func (l *logs) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.content.Write(p)
}

func (l *logs) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.content.String()
}

type record struct {
	Level string
	Msg   string
	Line  string
	Error string
	Retry time.Duration
}

func (l *logs) records(t *testing.T, message string) []record {
	t.Helper()
	var found []record
	for line := range strings.Lines(l.String()) {
		var entry record
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("%s: %v", line, err)
		}
		if entry.Msg == message {
			found = append(found, entry)
		}
	}
	return found
}

type fixture struct {
	*Tunnel
	t       *testing.T
	journal string
	logs    *logs
}

func newFixture(t *testing.T, mode string) *fixture {
	t.Helper()
	f := &fixture{t: t, journal: t.TempDir(), logs: &logs{}}
	t.Setenv(modeVariable, mode)
	t.Setenv(journalVariable, f.journal)
	t.Setenv("GORACE", "atexit_sleep_ms=0")
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(f.logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(previous) })
	f.Tunnel = New(Options{DataDir: t.TempDir(), Token: testToken, Command: hostrunner.Cloudflared})
	f.installer.assets = nil
	f.timing = timing{
		minBackoff: time.Millisecond, maxBackoff: 4 * time.Millisecond, stableUptime: never,
		readyInterval: never, readyTimeout: waitTimeout, minMisses: 2, maxMisses: 3,
	}
	return f
}

func executable(t *testing.T) string {
	t.Helper()
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func preinstall(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(executable(t), path); err != nil {
		t.Fatal(err)
	}
}

func (f *fixture) start() (stop func()) {
	f.t.Helper()
	ctx, cancel := context.WithCancel(f.t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.Run(ctx)
	}()
	stop = func() {
		cancel()
		<-done
	}
	f.t.Cleanup(stop)
	return stop
}

func (f *fixture) launches() []launch {
	f.t.Helper()
	content, err := os.ReadFile(filepath.Join(f.journal, "launches"))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		f.t.Fatal(err)
	}
	var found []launch
	for line := range strings.Lines(string(content)) {
		var entry launch
		if strings.HasSuffix(line, "\n") {
			if err := json.Unmarshal([]byte(line), &entry); err != nil {
				f.t.Fatal(err)
			}
			found = append(found, entry)
		}
	}
	return found
}

func (f *fixture) stoppedGracefully() bool {
	_, err := os.Stat(filepath.Join(f.journal, "stopped"))
	return err == nil
}

func eventually(t *testing.T, what string, condition func() bool) {
	t.Helper()
	for deadline := time.Now().Add(waitTimeout); !condition(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting until %s", what)
		}
	}
}

func groupIsGone(pid int) func() bool {
	return func() bool { return errors.Is(syscall.Kill(-pid, 0), syscall.ESRCH) }
}

func (f *fixture) serve(content []byte, archived bool, handler func(attempt int64, w http.ResponseWriter) bool) *atomic.Int64 {
	f.t.Helper()
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if attempt := requests.Add(1); handler == nil || handler(attempt, w) {
			w.Write(content)
		}
	}))
	f.t.Cleanup(server.Close)
	sum := sha256.Sum256(content)
	f.installer.source = server.URL + "/"
	f.installer.assets = map[string]asset{f.installer.platform: {"cloudflared-test", hex.EncodeToString(sum[:]), archived}}
	return &requests
}

func launcher(t *testing.T) []byte {
	t.Helper()
	return []byte("#!/bin/sh\nexec '" + executable(t) + "' \"$@\"\n")
}

func archive(t *testing.T, name string, content []byte) []byte {
	t.Helper()
	var packed bytes.Buffer
	compressed := gzip.NewWriter(&packed)
	files := tar.NewWriter(compressed)
	if err := files.WriteHeader(&tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0o755, Size: int64(len(content))}); err != nil {
		t.Fatal(err)
	}
	if _, err := files.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(files.Close(), compressed.Close()); err != nil {
		t.Fatal(err)
	}
	return packed.Bytes()
}

func TestTheBinaryIsInstalledOnceAndRun(t *testing.T) {
	for _, archived := range []bool{false, true} {
		t.Run(fmt.Sprintf("archived %t", archived), func(t *testing.T) {
			f := newFixture(t, "ready")
			content := launcher(t)
			if archived {
				content = archive(t, binaryName, content)
			}
			requests := f.serve(content, archived, nil)
			for run := 1; run <= 2; run++ {
				stop := f.start()
				eventually(t, "cloudflared runs", func() bool { return len(f.launches()) >= run })
				stop()
			}
			if requests.Load() != 1 {
				t.Errorf("requests = %d", requests.Load())
			}
			info, err := os.Stat(f.installer.path())
			if err != nil || info.Mode() != 0o700 {
				t.Errorf("binary = %v, %v", info, err)
			}
			if entries, err := os.ReadDir(filepath.Dir(f.installer.path())); err != nil || len(entries) != 1 {
				t.Errorf("entries = %v, %v", entries, err)
			}
		})
	}
}

func TestARejectedDownloadIsNeverInstalled(t *testing.T) {
	for name, tt := range map[string]struct {
		change func(*fixture)
		want   string
	}{
		"checksum": {func(f *fixture) {
			release := f.installer.assets[f.installer.platform]
			release.sha256 = strings.Repeat("0", 64)
			f.installer.assets[f.installer.platform] = release
		}, "checksum"},
		"size":        {func(f *fixture) { f.installer.maxBytes = 8 }, "larger than"},
		"platform":    {func(f *fixture) { f.installer.platform = "plan9-arm64" }, "not available"},
		"wrong entry": {func(f *fixture) { f.serve(archive(f.t, "other", launcher(f.t)), true, nil) }, "find cloudflared"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t, "ready")
			f.serve(launcher(t), false, nil)
			tt.change(f)
			stop := f.start()
			eventually(t, "the download is retried", func() bool { return len(f.logs.records(t, "the tunnel is down")) >= 2 })
			stop()
			for _, entry := range f.logs.records(t, "the tunnel is down") {
				if !strings.Contains(entry.Error, tt.want) {
					t.Errorf("error = %q", entry.Error)
				}
			}
			if launches := f.launches(); len(launches) != 0 {
				t.Errorf("launches = %+v", launches)
			}
			if entries, err := os.ReadDir(filepath.Dir(f.installer.path())); err == nil && len(entries) != 0 {
				t.Errorf("entries = %v", entries)
			}
		})
	}
}

func TestAFailedDownloadIsRetried(t *testing.T) {
	f := newFixture(t, "ready")
	requests := f.serve(launcher(t), false, func(attempt int64, w http.ResponseWriter) bool {
		if attempt <= 2 {
			w.WriteHeader(http.StatusBadGateway)
		}
		return attempt > 2
	})
	stop := f.start()
	eventually(t, "cloudflared runs", func() bool { return len(f.launches()) > 0 })
	stop()
	if requests.Load() != 3 {
		t.Errorf("requests = %d", requests.Load())
	}
}

func TestStoppingInterruptsADownload(t *testing.T) {
	f := newFixture(t, "ready")
	release := make(chan struct{})
	defer close(release)
	requests := f.serve(nil, false, func(int64, http.ResponseWriter) bool {
		<-release
		return true
	})
	stop := f.start()
	eventually(t, "the download starts", func() bool { return requests.Load() > 0 })
	stop()
}

func TestRestartsBackOffUntilTheConnectionWasStable(t *testing.T) {
	const unit = time.Millisecond
	for _, tt := range []struct {
		name   string
		mode   string
		stable time.Duration
		want   []time.Duration
	}{
		{"never connected", "crash", 0, []time.Duration{unit, 2 * unit, 4 * unit, 4 * unit}},
		{"briefly connected", "flaky", never, []time.Duration{unit, 2 * unit, 4 * unit, 4 * unit}},
		{"stably connected", "flaky", 0, []time.Duration{unit, unit, unit, unit}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f := newFixture(t, tt.mode)
			preinstall(t, f.installer.path())
			f.stableUptime = tt.stable
			stop := f.start()
			eventually(t, "cloudflared restarts", func() bool { return len(f.logs.records(t, "the tunnel is down")) >= len(tt.want) })
			stop()
			var retries []time.Duration
			for _, entry := range f.logs.records(t, "the tunnel is down")[:len(tt.want)] {
				retries = append(retries, entry.Retry)
				if entry.Error != "cloudflared exited: exit status 1" {
					t.Errorf("error = %q", entry.Error)
				}
			}
			if !slices.Equal(retries, tt.want) {
				t.Errorf("retries = %v, want %v", retries, tt.want)
			}
		})
	}
}

func TestAnUnreadyProcessIsRestarted(t *testing.T) {
	for _, mode := range []string{"unready", "silent"} {
		t.Run(mode, func(t *testing.T) {
			f := newFixture(t, mode)
			preinstall(t, f.installer.path())
			f.readyInterval = 5 * time.Millisecond
			stop := f.start()
			eventually(t, "cloudflared restarts", func() bool { return len(f.logs.records(t, "the tunnel is down")) >= 2 })
			stop()
			for _, entry := range f.logs.records(t, "the tunnel is down") {
				if entry.Error != errNotReady.Error() {
					t.Errorf("error = %q", entry.Error)
				}
			}
		})
	}
}

func TestReadinessChecks(t *testing.T) {
	const (
		ready   = http.StatusOK
		unready = http.StatusServiceUnavailable
		unclear = http.StatusInternalServerError
	)
	for _, tt := range []struct {
		name      string
		tolerated int
		answers   []int
		restarts  bool
		want      int
	}{
		{"consecutive misses", 2, []int{ready, unready, unready}, true, 3},
		{"a recovery starts over", 2, []int{unready, ready, unready, ready}, false, 2},
		{"an unclear answer is not a miss", 2, []int{unready, unclear, unclear}, false, 2},
		{"tolerance grows", 3, []int{unready, unready, unready}, true, 3},
		{"tolerance is restored", 3, []int{unready, unready, ready}, false, 2},
	} {
		t.Run(tt.name, func(t *testing.T) {
			ctx, stop := context.WithCancelCause(t.Context())
			defer stop(nil)
			var served int
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if served == len(tt.answers) {
					stop(nil)
					return
				}
				w.WriteHeader(tt.answers[served])
				served++
			}))
			defer server.Close()
			f := newFixture(t, "")
			f.readyInterval, f.tolerated = time.Millisecond, tt.tolerated
			f.watch(ctx, &output{metrics: strings.TrimPrefix(server.URL, "http://")}, stop)
			if restarted := errors.Is(context.Cause(ctx), errNotReady); restarted != tt.restarts {
				t.Errorf("restarted = %t", restarted)
			}
			if f.tolerated != tt.want {
				t.Errorf("tolerated = %d, want %d", f.tolerated, tt.want)
			}
		})
	}
}

func TestTheTokenStaysOutOfArgumentsAndLogs(t *testing.T) {
	f := newFixture(t, "ready")
	preinstall(t, f.installer.path())
	stop := f.start()
	eventually(t, "cloudflared reports a problem", func() bool { return strings.Contains(f.logs.String(), "synthetic problem") })
	eventually(t, "cloudflared runs", func() bool { return len(f.launches()) > 0 })
	stop()
	if started := f.launches()[0]; started.Token != testToken || strings.Contains(strings.Join(started.Args, " "), testToken) {
		t.Errorf("launch = %+v", started)
	}
	if strings.Contains(f.logs.String(), testToken) {
		t.Errorf("logs = %s", f.logs)
	}
}

func TestLinesAreClassified(t *testing.T) {
	f := newFixture(t, "")
	out := &output{token: testToken}
	for _, chunk := range []string{
		"INF Starting metrics server on 127.0.0.1:4", "0123/metrics\nINF Registered tunnel connection connIndex=0\n",
		"ERR lost synthetic-tun", "nel-token\n", strings.Repeat("x", maxLineBytes), testToken + "\n\n", "Provided Tunnel token is not valid.",
	} {
		if n, err := out.Write([]byte(chunk)); n != len(chunk) || err != nil {
			t.Fatalf("write = %d, %v", n, err)
		}
	}
	out.flush()
	var got []string
	for _, entry := range f.logs.records(t, "cloudflared") {
		got = append(got, entry.Level+" "+entry.Line)
	}
	want := []string{
		"DEBUG INF Starting metrics server on 127.0.0.1:40123/metrics", "INFO INF Registered tunnel connection connIndex=0",
		"WARN ERR lost [redacted]", "WARN Provided Tunnel token is not valid.",
	}
	if !slices.Equal(got, want) {
		t.Errorf("records = %q", got)
	}
	if metrics, connected := out.state(); metrics != "127.0.0.1:40123" || !connected {
		t.Errorf("state = %q, %t", metrics, connected)
	}
	if strings.Contains(f.logs.String(), testToken) {
		t.Error("the logs contain the token")
	}
}

func TestStoppingLetsCloudflaredFinish(t *testing.T) {
	f := newFixture(t, "ready")
	preinstall(t, f.installer.path())
	stop := f.start()
	eventually(t, "cloudflared runs", func() bool { return len(f.launches()) > 0 })
	stop()
	if !f.stoppedGracefully() {
		t.Error("cloudflared was not asked to stop")
	}
	eventually(t, "the process group ends", groupIsGone(f.launches()[0].PID))
}

func TestAStubbornProcessIsKilled(t *testing.T) {
	f := newFixture(t, "stubborn")
	preinstall(t, f.installer.path())
	f.Command = func(ctx context.Context, binary, token string) (*exec.Cmd, error) {
		cmd, err := hostrunner.Cloudflared(ctx, binary, token)
		cmd.WaitDelay = 20 * time.Millisecond
		return cmd, err
	}
	stop := f.start()
	eventually(t, "cloudflared runs", func() bool { return len(f.launches()) > 0 })
	stop()
	if f.stoppedGracefully() {
		t.Error("cloudflared stopped by itself")
	}
	eventually(t, "the process group ends", groupIsGone(f.launches()[0].PID))
}

func TestCloudflaredDiesWithItsOwner(t *testing.T) {
	f := newFixture(t, "stubborn")
	preinstall(t, f.installer.path())
	owner := exec.Command(executable(t))
	owner.Env = append(os.Environ(), ownerVariable+"="+f.DataDir)
	if err := owner.Start(); err != nil {
		t.Fatal(err)
	}
	defer owner.Process.Kill()
	eventually(t, "cloudflared runs", func() bool { return len(f.launches()) > 0 })
	pid := f.launches()[0].PID
	if groupIsGone(pid)() {
		t.Fatal("cloudflared is not running")
	}
	if err := owner.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	owner.Wait()
	eventually(t, "the process group ends", groupIsGone(pid))
}
