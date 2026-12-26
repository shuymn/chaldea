package hostrunner

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner/sshtest"
	"github.com/shuymn/chaldea/internal/store"
)

var batchOptions = []string{"-T", "-o", "BatchMode=yes"}

func remoteRunner(t *testing.T, ssh *sshtest.SSH, host store.Host, commands Commands) *HostRunner {
	t.Helper()
	if host.Address == "" {
		host.Address = sshtest.Address
	}
	host.ID, host.Name = "remote-dev", "Remote dev"
	runner, err := New(Options{
		DataDir: t.TempDir(), SSHBinary: ssh.Binary, Socket: "/workspace/data/chaldea.sock", Commands: fixedCommands(commands),
		Hosts: func(_ context.Context, id string) (store.Host, error) {
			if id != host.ID {
				return store.Host{}, store.ErrHostNotFound
			}
			return host, nil
		},
	}).Host(t.Context(), host.ID)
	if err != nil {
		t.Fatal(err)
	}
	return runner
}

func TestRemoteDiscoveryAndWorktrees(t *testing.T) {
	t.Setenv(config.DeviceTokenVariable, "generic-device-token")
	t.Setenv(config.SocketVariable, "/workspace/data/chaldea.sock")
	ssh := sshtest.Install(t)
	repo := repository(t)
	linked := filepath.Join(filepath.Dir(repo), "it's linked")
	git(t, repo, "worktree", "add", "-b", "topic", linked)
	runner := remoteRunner(t, ssh, store.Host{}, Commands{Repositories: Command{"printf", `%s\n`, linked, repo, "relative", "/workspace/bare.git"}})

	repositories, err := runner.Repositories(t.Context())
	want := []Repository{{Path: repo, Name: "acme/webapp"}, {Path: "/workspace/bare.git", Name: "workspace/bare.git"}}
	if err != nil || !reflect.DeepEqual(repositories, want) {
		t.Errorf("repositories = %+v, %v", repositories, err)
	}
	scratch, err := runner.Resolve(t.Context(), Workspace{})
	if err != nil || scratch.Cwd != filepath.Join(ssh.Home, ".chaldea/scratch") {
		t.Errorf("scratch = %+v, %v", scratch, err)
	}
	if existing, err := runner.Resolve(t.Context(), Workspace{Repository: repo, Worktree: linked}); err != nil || existing != (Location{Cwd: linked, Branch: "topic"}) {
		t.Errorf("existing = %+v, %v", existing, err)
	}
	created, err := runner.Resolve(t.Context(), Workspace{Repository: repo, NewWorktree: true})
	if err != nil || !strings.HasPrefix(created.Cwd, filepath.Join(ssh.Home, ".chaldea/worktrees/webapp-")) || git(t, created.Cwd, "branch", "--show-current") != created.Branch {
		t.Errorf("created = %+v, %v", created, err)
	}
	if _, err := runner.Resolve(t.Context(), Workspace{Repository: t.TempDir()}); !errors.Is(err, ErrInvalidWorkspace) {
		t.Errorf("invalid repository = %v", err)
	}
	for _, call := range ssh.Calls() {
		if !slices.Equal(call.Options, batchOptions) || call.Address != sshtest.Address || !slices.Equal(call.Environment, []string{"token=", "socket="}) {
			t.Errorf("call = %+v", call)
		}
	}
}

func TestRemoteScratchFollowsTheHost(t *testing.T) {
	ssh := sshtest.Install(t)
	absolute := filepath.Join(t.TempDir(), "it's scratch")
	for configured, want := range map[string]string{absolute: absolute, "work/$HOME": filepath.Join(ssh.Home, "work/$HOME")} {
		got, err := remoteRunner(t, ssh, store.Host{ScratchDir: configured}, Commands{}).Scratch(t.Context())
		if err != nil || got != want {
			t.Errorf("scratch of %q = %q, %v", configured, got, err)
		}
		if info, err := os.Stat(want); err != nil || info.Mode().Perm() != 0o700 {
			t.Errorf("scratch directory = %v, %v", info, err)
		}
	}
}

func TestRemoteDiscoveryReportsAConfiguredCommand(t *testing.T) {
	ssh := sshtest.Install(t)
	for name, command := range map[string]Command{"missing": {"chaldea-missing-command"}, "failing": {"false"}, "silent": {"true"}} {
		repositories, err := remoteRunner(t, ssh, store.Host{}, Commands{Repositories: command}).Repositories(t.Context())
		if (err != nil) != (name != "silent") || len(repositories) != 0 {
			t.Errorf("%s = %+v, %v", name, repositories, err)
		}
	}
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	repositories, err := remoteRunner(t, ssh, store.Host{}, Commands{}).Repositories(t.Context())
	if err != nil || repositories == nil || len(repositories) != 0 {
		t.Errorf("missing default = %+v, %v", repositories, err)
	}
}

func TestUnreachableHostIsReported(t *testing.T) {
	ssh := sshtest.Install(t)
	runner := remoteRunner(t, ssh, store.Host{Address: sshtest.Unreachable}, Commands{})
	if _, err := runner.Repositories(t.Context()); err == nil || !strings.Contains(err.Error(), "connection refused") {
		t.Errorf("repositories = %v", err)
	}
	if _, err := runner.Scratch(t.Context()); err == nil || !strings.Contains(err.Error(), "connection refused") {
		t.Errorf("scratch = %v", err)
	}
	unknown := New(Options{Hosts: func(context.Context, string) (store.Host, error) { return store.Host{}, store.ErrHostNotFound }})
	if _, err := unknown.Host(t.Context(), "missing"); !errors.Is(err, store.ErrHostNotFound) {
		t.Errorf("unknown host = %v", err)
	}
}

func TestRemoteAgentReceivesItsEnvironment(t *testing.T) {
	t.Setenv(config.DeviceTokenVariable, "generic-device-token")
	ssh := sshtest.Install(t)
	cwd := filepath.Join(ssh.Home, "it's here")
	if err := os.Mkdir(cwd, 0o700); err != nil {
		t.Fatal(err)
	}
	target := config.Target{
		Command: "sh", Args: []string{"-c", `printf '%s|' "$(pwd)" "$MODE" "$CHALDEA_DEVICE_TOKEN" "$CHALDEA_SOCKET" "$REMOTE" "$1"`, "agent", "a 'b' $HOME"},
		Env: map[string]string{"MODE": "it's $(acp)", config.DeviceTokenVariable: "configured-token"},
	}
	runner := remoteRunner(t, ssh, store.Host{}, Commands{})
	cmd, err := runner.Agent(Process{SessionID: "session-1", Cwd: cwd, Target: target})
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.CombinedOutput()
	if want := cwd + "|it's $(acp)|||1|a 'b' $HOME|"; err != nil || string(output) != want {
		t.Errorf("agent saw %q, %v; want %q", output, err, want)
	}
	call := ssh.Calls()[0]
	if !slices.Equal(call.Options, batchOptions) || strings.Contains(call.Command, "token") {
		t.Errorf("call = %+v", call)
	}
	target.Env = map[string]string{"X; touch /tmp/x": "1"}
	if _, err := runner.Agent(Process{Cwd: cwd, Target: target}); err == nil {
		t.Error("an invalid variable name was accepted")
	}
}

func TestOnlyConversationAgentsForwardTheTools(t *testing.T) {
	ssh := sshtest.Install(t)
	runner := remoteRunner(t, ssh, store.Host{}, Commands{})
	forwarded := append(slices.Clone(batchOptions), "-o", "LogLevel=INFO", "-o", "ExitOnForwardFailure=no",
		"-o", "ControlMaster=no", "-o", "ControlPath=none", "-R", "127.0.0.1:0:127.0.0.1:4242")
	for i, tt := range []struct {
		process Process
		options []string
	}{
		{Process{SessionID: "session-1", MCPPort: 4242}, forwarded},
		{Process{MCPPort: 4242}, batchOptions},
		{Process{SessionID: "session-1"}, batchOptions},
	} {
		tt.process.Cwd, tt.process.Target = ssh.Home, config.Target{Command: "true"}
		cmd, err := runner.Agent(tt.process)
		if err != nil {
			t.Fatal(err)
		}
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatal(err)
		}
		if call := ssh.Calls()[i]; !slices.Equal(call.Options, tt.options) {
			t.Errorf("options = %q", call.Options)
		}
		if announced := strings.Contains(string(output), fmt.Sprintf("Allocated port %d for remote forward", ssh.RemotePort)); announced != (i == 0) {
			t.Errorf("output = %s", output)
		}
	}
}

func TestLocalAgentEnvironment(t *testing.T) {
	t.Setenv(config.DeviceTokenVariable, "generic-device-token")
	t.Setenv(config.SessionVariable, "inherited")
	runner, err := New(Options{DataDir: t.TempDir(), Socket: "/workspace/data/chaldea.sock"}).Host(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	target := config.Target{Command: "env", Env: map[string]string{"MODE": "acp", config.DeviceTokenVariable: "configured-token"}}
	for _, sessionID := range []string{"", "session-1"} {
		cmd, err := runner.Agent(Process{SessionID: sessionID, Cwd: t.TempDir(), Target: target})
		if err != nil {
			t.Fatal(err)
		}
		output, err := cmd.Output()
		if err != nil {
			t.Fatal(err)
		}
		environ := "\n" + string(output)
		if strings.Contains(environ, config.DeviceTokenVariable) || !strings.Contains(environ, "\nMODE=acp\n") || !strings.Contains(environ, "\nCHALDEA_SOCKET=/workspace/data/chaldea.sock\n") {
			t.Errorf("environment = %s", environ)
		}
		if strings.Contains(environ, "\nCHALDEA_SESSION_ID="+sessionID+"\n") != (sessionID != "") || strings.Contains(environ, "inherited") {
			t.Errorf("session %q: environment = %s", sessionID, environ)
		}
	}
}

func TestShells(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	runner := New(Options{DataDir: t.TempDir(), SSHBinary: "/usr/bin/ssh", Hosts: func(_ context.Context, id string) (store.Host, error) {
		if id == store.LocalHost.ID {
			return store.LocalHost, nil
		}
		return store.Host{ID: "remote-dev", Name: "Remote dev", Address: "remote-box"}, nil
	}})
	for id, want := range map[string]string{
		"":           `/bin/sh -l | sh · demo-app`,
		"remote-dev": `/usr/bin/ssh -tt -- remote-box exec /bin/sh -c 'cd -- '\''/workspace/demo-app'\'' && TERM=xterm-256color COLORTERM=truecolor exec "${SHELL:-/bin/sh}" -l' | ssh · Remote dev`,
	} {
		host, err := runner.Host(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		cmd, title := host.Shell(Process{SessionID: "session-1", Cwd: "/workspace/demo-app"})
		if got := fmt.Sprintf("%s | %s", strings.Join(cmd.Args, " "), title); got != want {
			t.Errorf("shell = %s, want %s", got, want)
		}
	}
	t.Setenv("SHELL", "relative-shell")
	if shell := loginShell(); !filepath.IsAbs(shell) {
		t.Errorf("fallback shell = %q", shell)
	}
}
