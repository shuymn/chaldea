package acp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/shuymn/chaldea/internal/config"
)

const (
	protocolVersion = 1
	clientName      = "chaldea"

	outputWaitDelay = 2 * time.Second
	stopStageDelay  = 2 * time.Second
	stderrTailBytes = 4 << 10
	farewellTimeout = 2 * time.Second
	forwardTimeout  = 2 * time.Second

	toolHint = "The chaldea MCP server provides history_search, history_read, and attachment_read for recorded sessions.\n" +
		"It also provides subagent_spawn for subagent sessions, session_create for independent main sessions, and artifact_upsert for documents shown to the operator."
)

var allocatedPort = regexp.MustCompile(`Allocated port (\d+) for (?:mux )?remote forward`)

var errAdditionalDirectories = errors.New("agent does not support additional directories")

type agent struct {
	*conn
	stdin        io.Closer
	pid          int
	exited       chan struct{}
	stderr       *stderrLog
	permit       chan struct{}
	capabilities capabilities

	emulatesFullAccess atomic.Bool
}

type feature bool

func (f *feature) UnmarshalJSON(raw []byte) error {
	*f = string(raw) != "null" && string(raw) != "false"
	return nil
}

type capabilities struct {
	LoadSession        bool `json:"loadSession"`
	PromptCapabilities struct {
		Image bool `json:"image"`
	} `json:"promptCapabilities"`
	MCPCapabilities struct {
		HTTP bool `json:"http"`
		SSE  bool `json:"sse"`
	} `json:"mcpCapabilities"`
	SessionCapabilities struct {
		AdditionalDirectories feature         `json:"additionalDirectories"`
		Options               feature         `json:"options"`
		Resume                feature         `json:"resume"`
		Fork                  feature         `json:"fork"`
		Close                 feature         `json:"close"`
		Delete                feature         `json:"delete"`
		SystemPrompt          feature         `json:"systemPrompt"`
		Meta                  json.RawMessage `json:"_meta"`
	} `json:"sessionCapabilities"`
	Meta json.RawMessage `json:"_meta"`

	steering bool
}

func advertises(meta json.RawMessage, path ...string) bool {
	for _, name := range path {
		var fields map[string]json.RawMessage
		if json.Unmarshal(meta, &fields) != nil {
			return false
		}
		meta = fields[name]
	}
	var advertised feature
	return len(meta) > 0 && json.Unmarshal(meta, &advertised) == nil && bool(advertised)
}

func (c capabilities) antigravity() bool { return advertises(c.Meta, "antigravity") }

func (c capabilities) ephemeral() bool {
	return advertises(c.SessionCapabilities.Meta, "ephemeral")
}

func (c capabilities) introduceTools(params map[string]any) {
	switch {
	case c.antigravity():
		meta := map[string]any{"eagerMcpServers": []string{config.MCPServerName}}
		if advertises(c.Meta, "antigravity", "systemPrompt", "append") {
			meta["systemPrompt"] = map[string]string{"append": toolHint}
		}
		params["_meta"] = map[string]any{"antigravity": meta}
	case bool(c.SessionCapabilities.SystemPrompt):
		params["systemPrompt"] = map[string]any{"mode": "append", "content": []contentBlock{textBlock(toolHint)}}
	}
}

func (c capabilities) acceptsMCPServer(server json.RawMessage) bool {
	var transport struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(server, &transport) != nil {
		return true
	}
	switch transport.Type {
	case "http":
		return c.MCPCapabilities.HTTP
	case "sse":
		return c.MCPCapabilities.SSE
	default:
		return true
	}
}

func (c capabilities) sessionParams(cwd string, additionalDirectories []string, mcpServers []json.RawMessage) (map[string]any, error) {
	servers := make([]json.RawMessage, 0, len(mcpServers))
	for _, server := range mcpServers {
		if c.acceptsMCPServer(server) {
			servers = append(servers, server)
		}
	}
	if omitted := len(mcpServers) - len(servers); omitted > 0 {
		slog.Warn("agent does not support the transport of some MCP servers", "omitted", omitted)
	}
	params := map[string]any{"cwd": cwd, "mcpServers": servers}
	if len(additionalDirectories) > 0 {
		if !c.SessionCapabilities.AdditionalDirectories {
			return nil, errAdditionalDirectories
		}
		params["additionalDirectories"] = additionalDirectories
	}
	return params, nil
}

func startAgent(ctx context.Context, cmd *exec.Cmd, h handler) (*agent, error) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = outputWaitDelay
	stdout, stdoutWriter := io.Pipe()
	stderr := &stderrLog{forwarded: make(chan int, 1)}
	cmd.Stdout, cmd.Stderr = stdoutWriter, stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, errors.Join(err, stdin.Close())
	}

	a := &agent{
		conn: newConn(stdin), stdin: stdin, pid: cmd.Process.Pid, exited: make(chan struct{}),
		stderr: stderr, permit: make(chan struct{}, 1),
	}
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
			"fs":          map[string]bool{"readTextFile": false, "writeTextFile": false},
			"terminal":    false,
			"plan":        struct{}{},
			"subagents":   struct{}{},
			"elicitation": map[string]any{"form": struct{}{}},
			"session": map[string]any{
				"configOptions": map[string]any{"boolean": struct{}{}},
				"notices":       struct{}{},
				"compaction":    struct{}{},
			},
			"_meta": map[string]bool{"terminal_output": true, "terminal_output_delta": true},
		},
		"clientInfo": map[string]string{"name": clientName, "version": config.Version},
	}
	return a.call(ctx, "initialize", params, func(raw json.RawMessage) error {
		var result struct {
			ProtocolVersion   int             `json:"protocolVersion"`
			AgentCapabilities capabilities    `json:"agentCapabilities"`
			Meta              json.RawMessage `json:"_meta"`
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			return err
		}
		if result.ProtocolVersion != protocolVersion {
			return fmt.Errorf("unsupported ACP version %d", result.ProtocolVersion)
		}
		a.capabilities = result.AgentCapabilities
		a.capabilities.steering = advertises(result.Meta, "steering", "supported")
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

func (a *agent) dispatching(send func()) {
	a.permit <- struct{}{}
	defer func() { <-a.permit }()
	send()
}

func (a *agent) farewell(method, sessionID string) {
	ctx, cancel := context.WithTimeout(context.Background(), farewellTimeout)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		var pending *call
		var err error
		a.dispatching(func() {
			pending, err = a.send(method, map[string]string{"sessionId": sessionID}, func(json.RawMessage) error { return nil })
		})
		if err == nil {
			err = pending.wait(ctx)
		}
		if err != nil {
			slog.Debug("agent session was not ended", "method", method, "error", err)
		}
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

func (a *agent) forwardedPort(ctx context.Context) (int, bool) {
	select {
	case port := <-a.stderr.forwarded:
		return port, true
	case <-time.After(forwardTimeout):
	case <-ctx.Done():
	}
	return 0, false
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

type stderrLog struct {
	mu      sync.Mutex
	content []byte

	line      []byte
	found     bool
	forwarded chan int
}

func (l *stderrLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.findPort(p)
	l.content = append(l.content, p...)
	if excess := len(l.content) - stderrTailBytes; excess > 0 {
		l.content = append([]byte(nil), l.content[excess:]...)
	}
	return len(p), nil
}

func (l *stderrLog) findPort(p []byte) {
	if l.found {
		return
	}
	l.line = append(l.line, p...)
	end := bytes.LastIndexByte(l.line, '\n')
	if end < 0 {
		l.line = l.line[max(0, len(l.line)-stderrTailBytes):]
		return
	}
	if match := allocatedPort.FindSubmatch(l.line[:end]); match != nil {
		if port, err := strconv.ParseUint(string(match[1]), 10, 16); err == nil {
			l.found = true
			l.forwarded <- int(port)
		}
	}
	l.line = append([]byte(nil), l.line[end+1:]...)
}

func (l *stderrLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.ToValidUTF8(string(l.content), "")
}
