package pty

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"
)

const waitTimeout = 20 * time.Second

type screen struct {
	t          *testing.T
	registry   *Registry
	terminal   *Terminal
	attachment *Attachment
	seen       string
}

func loginShell() string {
	if runtime.GOOS == "darwin" {
		return "/bin/zsh"
	}
	return "/bin/bash"
}

func openShell(t *testing.T, cwd string, onExit func(Info)) *screen {
	t.Helper()
	home := t.TempDir()
	cmd := exec.Command(loginShell(), "-l", "-i")
	cmd.Dir = cwd
	cmd.Env = []string{"HOME=" + home, "ZDOTDIR=" + home, "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "TERM=xterm-256color", "PS1=ready> "}
	registry := NewRegistry(onExit)
	t.Cleanup(registry.Shutdown)
	info, err := registry.Open(cmd, Info{SessionID: "session-1", Title: "shell", Size: Size{Cols: 80, Rows: 24}})
	if err != nil {
		t.Fatal(err)
	}
	terminal, err := registry.Get(info.ID)
	if err != nil {
		t.Fatal(err)
	}
	return &screen{t: t, registry: registry, terminal: terminal, attachment: terminal.Attach()}
}

func (s *screen) send(line string) {
	s.t.Helper()
	if err := s.terminal.EnqueueInput([]byte(line + "\n")); err != nil {
		s.t.Fatal(err)
	}
}

func (s *screen) until(marker string) string {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(s.t.Context(), waitTimeout)
	defer cancel()
	for {
		if before, after, found := strings.Cut(s.seen, marker); found {
			s.seen = after
			return before
		}
		chunk, err := s.attachment.Next(ctx)
		if err != nil {
			s.t.Fatalf("%q did not appear: %v in %q", marker, err, s.seen)
		}
		s.seen += string(chunk)
	}
}

func (s *screen) value(expression string) string {
	s.t.Helper()
	s.send(`printf '<%s:%s>\n' v "` + expression + `"`)
	s.until("<v:")
	return s.until(">")
}

func alive(t *testing.T, pid int) bool {
	t.Helper()
	running, err := processes()
	if err != nil {
		t.Fatal(err)
	}
	return slices.ContainsFunc(running, func(p process) bool { return p.pid == pid })
}

func TestLoginShellRunsInTheRequestedDirectory(t *testing.T) {
	cwd, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s := openShell(t, cwd, nil)
	if got := s.value("$(pwd -P)"); got != cwd {
		t.Errorf("cwd = %q, want %q", got, cwd)
	}
	if got := s.value("$(tty)"); !strings.HasPrefix(got, "/dev/") {
		t.Errorf("tty = %q", got)
	}
}

func TestResizeIgnoresEmptySizesAndSignalsTheShell(t *testing.T) {
	s := openShell(t, t.TempDir(), nil)
	if got := s.value("$(stty size)"); got != "24 80" {
		t.Errorf("initial size = %q", got)
	}
	s.send(`/bin/sh -c 'trap "echo caught-\$((40+2)); exit" WINCH; echo armed-$((1+1)); while :; do sleep 0.05; done'`)
	s.until("armed-2")
	for _, size := range []Size{{0, 0}, {120, 0}, {0, 36}, {-1, 5}, {1 << 16, 5}} {
		if err := s.terminal.Resize(size); err != nil {
			t.Error(err)
		}
	}
	if info := s.terminal.Info(); info.Size != (Size{80, 24}) {
		t.Errorf("size after empty resizes = %+v", info.Size)
	}
	if strings.Contains(s.seen, "caught-42") {
		t.Error("an empty resize reached the terminal")
	}
	if err := s.terminal.Resize(Size{Cols: 120, Rows: 36}); err != nil {
		t.Fatal(err)
	}
	s.until("caught-42")
	if got := s.value("$(stty size)"); got != "36 120" {
		t.Errorf("size = %q", got)
	}
	if info := s.terminal.Info(); info.Size != (Size{120, 36}) {
		t.Errorf("info = %+v", info)
	}
}

func TestInterruptOvertakesInputThatNobodyReads(t *testing.T) {
	for name, command := range map[string]string{
		"cooked": "sleep 600",
		"raw":    `/bin/sh -c 'stty raw -echo; trap "stty sane; exit" TERM; echo raw-$((40+2)); sleep 600 & wait'`,
	} {
		t.Run(name, func(t *testing.T) {
			s := openShell(t, t.TempDir(), nil)
			s.send("echo armed-$((1+1)); " + command)
			s.until(map[string]string{"cooked": "armed-2", "raw": "raw-42"}[name])
			for range 8 {
				if err := s.terminal.EnqueueInput([]byte(strings.Repeat("ignored line\n", 10_000))); err != nil {
					t.Fatal(err)
				}
			}
			if err := s.terminal.EnqueueInput(make([]byte, inputBytes)); !errors.Is(err, errInputFull) {
				t.Errorf("overflow = %v", err)
			}
			if err := s.terminal.Resize(Size{Cols: 100, Rows: 30}); err != nil {
				t.Error(err)
			}
			if err := s.terminal.EnqueueInput([]byte{interrupt}); err != nil {
				t.Fatal(err)
			}
			s.terminal.input.mu.Lock()
			pending := len(s.terminal.input.pending)
			s.terminal.input.mu.Unlock()
			if pending > 1 {
				t.Errorf("%d bytes wait ahead of the interrupt", pending)
			}
			if name == "cooked" {
				if got := s.value("$(stty size)"); got != "30 100" {
					t.Errorf("size = %q", got)
				}
			}
			started := time.Now()
			s.registry.Close(s.terminal.Info().ID)
			if elapsed := time.Since(started); elapsed > waitTimeout/2 {
				t.Errorf("closing took %s", elapsed)
			}
		})
	}
}

func TestOnlyTheFirstAttachmentReplies(t *testing.T) {
	s := openShell(t, t.TempDir(), nil)
	second := s.terminal.Attach()
	reply := func(a *Attachment, text string) {
		t.Helper()
		if err := a.Reply([]byte(text)); err != nil {
			t.Fatal(err)
		}
	}
	s.send("cat")
	reply(second, "from-second\n")
	reply(s.attachment, "from-first\n")
	if before := s.until("from-first"); strings.Contains(before, "from-second") {
		t.Errorf("both attachments replied: %q", before)
	}
	s.attachment.Detach()
	reply(s.attachment, "from-detached\n")
	reply(second, "from-successor\n")
	if before := s.until("from-successor"); strings.Contains(before, "from-detached") {
		t.Errorf("a detached client replied: %q", before)
	}
}

func TestClosingReapsEveryJobOfTheTerminal(t *testing.T) {
	s := openShell(t, t.TempDir(), nil)
	pids := filepath.Join(t.TempDir(), "pids")
	s.send(fmt.Sprintf(`/bin/sh -c 'trap "" HUP TERM; sleep 60 & echo $$ $! >> %s; wait' &`, pids))
	s.send(fmt.Sprintf(`(trap "" HUP; exec sleep 61) & echo $$ $! >> %s; echo started-$((1+1))`, pids))
	s.until("started-2")

	var recorded []int
	for deadline := time.Now().Add(waitTimeout); len(recorded) < 4; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("recorded = %v", recorded)
		}
		content, _ := os.ReadFile(pids)
		recorded = nil
		for field := range strings.FieldsSeq(string(content)) {
			pid, err := strconv.Atoi(field)
			if err != nil {
				t.Fatal(err)
			}
			recorded = append(recorded, pid)
		}
	}
	groups := map[int]bool{}
	for _, pid := range recorded {
		group, err := syscall.Getpgid(pid)
		if err != nil {
			t.Fatalf("job %d: %v", pid, err)
		}
		groups[group] = true
	}
	if len(groups) < 3 {
		t.Fatalf("job control is off: groups = %v", groups)
	}

	closed := s.registry.Close(s.terminal.Info().ID)
	for _, pid := range recorded {
		if alive(t, pid) {
			t.Errorf("process %d survived", pid)
		}
	}
	if len(closed) != 1 || closed[0].Running || closed[0].ExitCode == nil || len(s.registry.List()) != 0 {
		t.Errorf("closed = %+v, remaining = %+v", closed, s.registry.List())
	}
}

func TestExitedShellKeepsItsOutputAndCode(t *testing.T) {
	exits := make(chan Info, 1)
	s := openShell(t, t.TempDir(), func(info Info) { exits <- info })
	s.send("(trap '' HUP; exec sleep 62) & printf '<%s:%s>\\n' job $!; exit 7\nexit 7")
	s.until("<job:")
	pid, err := strconv.Atoi(s.until(">"))
	if err != nil {
		t.Fatal(err)
	}
	var exited Info
	select {
	case exited = <-exits:
	case <-time.After(waitTimeout):
		t.Fatal("the exit was not announced")
	}
	if exited.Running || *exited.ExitCode != 7 {
		t.Errorf("exited = %+v with code %d", exited, *exited.ExitCode)
	}
	for deadline := time.Now().Add(waitTimeout); alive(t, pid); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("job %d survived the shell", pid)
		}
	}
	var replayed strings.Builder
	attachment := s.terminal.Attach()
	for {
		chunk, err := attachment.Next(t.Context())
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		replayed.Write(chunk)
	}
	if !strings.Contains(replayed.String(), fmt.Sprintf("<job:%d>", pid)) || strings.HasPrefix(replayed.String(), terminalReset) {
		t.Errorf("replayed = %q", replayed.String())
	}
	if len(s.registry.List()) != 1 || len(s.registry.Close(exited.ID)) != 1 || len(exits) != 0 {
		t.Error("the exited terminal was not retained until it was closed")
	}
}

func TestSignalledShellReportsItsSignal(t *testing.T) {
	exits := make(chan Info, 1)
	s := openShell(t, t.TempDir(), func(info Info) { exits <- info })
	s.send("kill -KILL $$")
	if exited := <-exits; *exited.ExitCode != 128+int(syscall.SIGKILL) {
		t.Errorf("exit code = %d", *exited.ExitCode)
	}
}

func TestShutdownRejectsNewTerminals(t *testing.T) {
	s := openShell(t, t.TempDir(), nil)
	s.registry.Shutdown()
	if _, err := s.registry.Open(exec.Command("true"), Info{Size: Size{80, 24}}); !errors.Is(err, errClosed) {
		t.Errorf("err = %v", err)
	}
	if _, err := s.registry.Get(s.terminal.Info().ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("err = %v", err)
	}
}

func TestRingReplaysAlignedRecentOutput(t *testing.T) {
	var r ring
	for i := range 40_000 {
		r.write(fmt.Appendf(nil, "行%06d\n", i))
	}
	var replayed strings.Builder
	offset := int64(0)
	for {
		chunk, next := r.read(offset)
		if len(chunk) == 0 {
			break
		}
		replayed.Write(chunk)
		offset = next
	}
	text, reset := strings.CutPrefix(replayed.String(), terminalReset+"行")
	if !reset || !utf8.ValidString(text) || !strings.HasSuffix(text, "行039999\n") || len(text) > ringBytes || len(text) < ringBytes-alignmentScan {
		t.Errorf("replayed %d bytes starting %q", replayed.Len(), replayed.String()[:20])
	}
	r.write([]byte("x"))
	if chunk, next := r.read(offset); string(chunk) != "x" || next != r.end {
		t.Errorf("live = %q", chunk)
	}
}

func TestCloseInterruptsPendingReadWhileSlaveRemainsOpen(t *testing.T) {
	master, slave, err := openPair()
	if err != nil {
		t.Fatal(err)
	}
	defer slave.Close()

	done := make(chan error, 1)
	go func() {
		var buf [64]byte
		_, readErr := master.Read(buf[:])
		done <- readErr
	}()
	time.Sleep(20 * time.Millisecond)
	if err := master.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, os.ErrClosed) {
			t.Errorf("read error = %v, want %v", err, os.ErrClosed)
		}
	case <-time.After(time.Second):
		t.Fatal("Close did not interrupt a blocked Read")
	}
}
