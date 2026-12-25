package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/shuymn/chaldea/internal/config"
)

const (
	protocolVersion = 1
	clientName      = "chaldea"
	clientVersion   = "0.1.0"

	outputWaitDelay = 2 * time.Second
	stopStageDelay  = 2 * time.Second
	stderrTailBytes = 4 << 10
)

type agent struct {
	*conn
	stdin       io.Closer
	pid         int
	exited      chan struct{}
	loadSession bool
}

func startAgent(ctx context.Context, target config.Target, cwd string, h handler) (*agent, error) {
	cmd := exec.Command(target.Command, target.Args...)
	cmd.Dir = cwd
	cmd.Env = os.Environ()
	for name, value := range target.Env {
		cmd.Env = append(cmd.Env, name+"="+value)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = outputWaitDelay
	stdout, stdoutWriter := io.Pipe()
	stderr := &tail{}
	cmd.Stdout, cmd.Stderr = stdoutWriter, stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, errors.Join(err, stdin.Close())
	}

	a := &agent{conn: newConn(stdin), stdin: stdin, pid: cmd.Process.Pid, exited: make(chan struct{})}
	go func() {
		err := cmd.Wait()
		syscall.Kill(-a.pid, syscall.SIGKILL)
		stdoutWriter.CloseWithError(exitError(err, stderr.String()))
		close(a.exited)
	}()
	go func() {
		stdout.CloseWithError(a.serve(stdout, h))
		a.stop()
	}()

	if err := a.initialize(ctx); err != nil {
		a.stop()
		return nil, fmt.Errorf("initialize agent: %w", err)
	}
	return a, nil
}

func exitError(err error, stderr string) error {
	status := "exit status 0"
	if err != nil {
		status = err.Error()
	}
	if stderr = strings.TrimSpace(stderr); stderr != "" {
		status += ": " + stderr
	}
	return fmt.Errorf("agent exited: %s", status)
}

func (a *agent) initialize(ctx context.Context) error {
	params := map[string]any{
		"protocolVersion": protocolVersion,
		"clientCapabilities": map[string]any{
			"fs":       map[string]bool{"readTextFile": false, "writeTextFile": false},
			"terminal": false,
			"session":  map[string]any{"configOptions": map[string]any{"boolean": struct{}{}}},
		},
		"clientInfo": map[string]string{"name": clientName, "version": clientVersion},
	}
	return a.call(ctx, "initialize", params, func(raw json.RawMessage) error {
		var result struct {
			ProtocolVersion   int `json:"protocolVersion"`
			AgentCapabilities struct {
				LoadSession bool `json:"loadSession"`
			} `json:"agentCapabilities"`
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			return err
		}
		if result.ProtocolVersion != protocolVersion {
			return fmt.Errorf("unsupported ACP version %d", result.ProtocolVersion)
		}
		a.loadSession = result.AgentCapabilities.LoadSession
		return nil
	})
}

func (a *agent) alive() bool {
	select {
	case <-a.closed:
		return false
	default:
		return true
	}
}

func (a *agent) stop() {
	a.stdin.Close()
	for _, signal := range []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL} {
		select {
		case <-a.exited:
			return
		case <-time.After(stopStageDelay):
			syscall.Kill(-a.pid, signal)
		}
	}
	<-a.exited
}

type tail struct {
	mu      sync.Mutex
	content []byte
}

func (t *tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.content = append(t.content, p...)
	if excess := len(t.content) - stderrTailBytes; excess > 0 {
		t.content = append([]byte(nil), t.content[excess:]...)
	}
	return len(p), nil
}

func (t *tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.ToValidUTF8(string(t.content), "")
}
