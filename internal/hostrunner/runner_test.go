package hostrunner

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/shuymn/chaldea/internal/config"
)

func fixedCommands(commands Commands) func(context.Context) (Commands, error) {
	return func(context.Context) (Commands, error) { return commands, nil }
}

func localRunner(t *testing.T, dataDir string, commands func(context.Context) (Commands, error)) *HostRunner {
	t.Helper()
	runner, err := New(Options{DataDir: dataDir, Commands: commands}).Host(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	return runner
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=Operator", "-c", "user.email=operator@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"}, args...)...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, output)
	}
	return strings.TrimSpace(string(output))
}

func repository(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "acme", "webapp")
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatal(err)
	}
	git(t, path, "init", "--initial-branch=main")
	git(t, path, "commit", "--allow-empty", "--message=initial")
	return path
}

func TestCommandsDoNotInheritTheDeviceToken(t *testing.T) {
	t.Setenv(config.DeviceTokenVariable, "generic-device-token")
	t.Setenv("CHALDEA_TEST_INHERITED", "yes")
	output, err := localRunner(t, t.TempDir(), nil).run(t.Context(), t.TempDir(), Command{"env"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(output, config.DeviceTokenVariable) || !strings.Contains(output, "CHALDEA_TEST_INHERITED=yes") {
		t.Errorf("environment = %s", output)
	}
}

func TestLocalProcessesFindTheRunningExecutable(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	link := filepath.Join(dataDir, "bin", "chaldea")
	if err := os.Mkdir(filepath.Dir(link), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/workspace/previous", link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", "/usr/bin:/bin")
	t.Setenv("SHELL", "/bin/sh")
	host := localRunner(t, dataDir, nil)
	target := config.Target{Command: "/usr/bin/env", Env: map[string]string{"PATH": "/opt/agent/bin"}}
	agent, err := host.Agent(Process{Cwd: dataDir, Target: target})
	if err != nil {
		t.Fatal(err)
	}
	shell, _ := host.Shell(Process{Cwd: dataDir})
	for path, environ := range map[string][]string{"/opt/agent/bin": agent.Env, "/usr/bin:/bin": shell.Env} {
		if got, want := environ[len(environ)-1], "PATH="+filepath.Dir(link)+":"+path; got != want {
			t.Errorf("got %s, want %s", got, want)
		}
	}
	if linked, err := os.Readlink(link); err != nil || linked != executable {
		t.Errorf("link = %q, %v", linked, err)
	}
	entries, err := os.ReadDir(filepath.Dir(link))
	if info, statErr := os.Stat(filepath.Dir(link)); err != nil || statErr != nil || len(entries) != 1 || info.Mode().Perm() != 0o700 {
		t.Errorf("bin = %v, %v", entries, err)
	}
}

func TestParseWorktrees(t *testing.T) {
	got := parseWorktrees(`worktree /workspace/demo app
HEAD 0123456789012345678901234567890123456789
branch refs/heads/main

worktree /workspace/detached
HEAD 0123456789012345678901234567890123456789
detached

worktree /workspace/gone
HEAD 0123456789012345678901234567890123456789
branch refs/heads/gone
prunable gitdir file points to non-existent location

worktree /workspace/topic
HEAD 0123456789012345678901234567890123456789
branch refs/heads/feature/topic
locked

`)
	want := []Worktree{
		{Path: "/workspace/demo app", Branch: "main", IsMain: true},
		{Path: "/workspace/detached"},
		{Path: "/workspace/topic", Branch: "feature/topic"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v, want %+v", got, want)
	}
	if bare := parseWorktrees("worktree /workspace/demo.git\nbare\n\nworktree /workspace/topic\nbranch refs/heads/topic\n"); len(bare) != 1 || bare[0].IsMain {
		t.Errorf("bare repository = %+v", bare)
	}
}

func TestRepositories(t *testing.T) {
	for _, tt := range []struct {
		name    string
		command Command
		want    []Repository
		failure bool
	}{
		{"listing", Command{"printf", `/workspace/example/demo-app\nrelative\n\n/demo\n`}, []Repository{{"/workspace/example/demo-app", "example/demo-app"}, {"/demo", "demo"}}, false},
		{"missing default", nil, []Repository{}, false},
		{"missing command", Command{"chaldea-missing-command"}, nil, true},
		{"failing command", Command{"false"}, nil, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if tt.command == nil {
				t.Setenv("PATH", t.TempDir())
			}
			got, err := localRunner(t, t.TempDir(), fixedCommands(Commands{Repositories: tt.command})).Repositories(t.Context())
			if (err != nil) != tt.failure || !reflect.DeepEqual(got, tt.want) {
				t.Errorf("got %+v, %v; want %+v", got, err, tt.want)
			}
		})
	}
}

func TestRepositoriesOmitsLinkedCheckouts(t *testing.T) {
	repo := repository(t)
	library := repository(t)
	root := filepath.Dir(repo)
	flat := filepath.Join(root, "webapp-topic")
	nested := filepath.Join(root, "demo-worktrees", "chore", "topic")
	git(t, repo, "worktree", "add", "-b", "topic", flat)
	git(t, repo, "worktree", "add", "-b", "chore/topic", nested)
	git(t, repo, "-c", "protocol.file.allow=always", "submodule", "add", library, "vendor/library")
	submodule := filepath.Join(repo, "vendor", "library")
	for _, linked := range []string{flat, nested, submodule} {
		if info, err := os.Stat(filepath.Join(linked, ".git")); err != nil || info.IsDir() {
			t.Fatalf("%s is not a linked checkout: %v", linked, err)
		}
	}

	command := Command{"printf", `%s\n`, flat, repo, nested, submodule}
	got, err := localRunner(t, t.TempDir(), fixedCommands(Commands{Repositories: command})).Repositories(t.Context())
	want := []Repository{{Path: repo, Name: "acme/webapp"}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v, %v; want %+v", got, err, want)
	}
}

func TestResolveNewWorktreeIsolatesCheckout(t *testing.T) {
	for name, command := range map[string]Command{
		"default": nil,
		"custom":  {"git", "-C", "{repository}", "worktree", "add", "-b", "{branch}", "../custom/{branch}"},
	} {
		t.Run(name, func(t *testing.T) {
			repo := repository(t)
			local := localRunner(t, filepath.Join(filepath.Dir(repo), "data"), fixedCommands(Commands{Worktree: command}))
			location, err := local.Resolve(t.Context(), Workspace{Repository: repo, NewWorktree: true})
			if err != nil {
				t.Fatal(err)
			}
			if location.Cwd == repo || !filepath.IsAbs(location.Cwd) || !strings.HasPrefix(location.Branch, branchNamespace) {
				t.Errorf("location = %+v", location)
			}
			if got := git(t, location.Cwd, "branch", "--show-current"); got != location.Branch {
				t.Errorf("worktree branch = %q, want %q", got, location.Branch)
			}
			if got := git(t, repo, "branch", "--show-current"); got != "main" {
				t.Errorf("repository checkout moved to %q", got)
			}

			worktrees, err := local.Worktrees(t.Context(), repo)
			want := []Worktree{{Path: repo, Branch: "main", IsMain: true}, {Path: location.Cwd, Branch: location.Branch}}
			if err != nil || !reflect.DeepEqual(worktrees, want) {
				t.Errorf("worktrees = %+v, %v; want %+v", worktrees, err, want)
			}
			existing, err := local.Resolve(t.Context(), Workspace{Repository: repo, Worktree: location.Cwd})
			if err != nil || existing != location {
				t.Errorf("existing = %+v, %v; want %+v", existing, err, location)
			}
		})
	}
}

func TestResolveRepositoryAndScratch(t *testing.T) {
	repo := repository(t)
	dataDir := t.TempDir()
	local := localRunner(t, dataDir, fixedCommands(Commands{}))

	if got, err := local.Resolve(t.Context(), Workspace{Repository: repo}); err != nil || got != (Location{Cwd: repo, Branch: "main"}) {
		t.Errorf("repository = %+v, %v", got, err)
	}
	got, err := local.Resolve(t.Context(), Workspace{})
	if err != nil || got != (Location{Cwd: filepath.Join(dataDir, "scratch")}) {
		t.Errorf("scratch = %+v, %v", got, err)
	}
	if info, err := os.Stat(got.Cwd); err != nil || !info.IsDir() {
		t.Errorf("scratch directory: %v", err)
	}
}

func TestResolveRejectsInvalidWorkspace(t *testing.T) {
	repo := repository(t)
	local := localRunner(t, t.TempDir(), fixedCommands(Commands{}))
	for name, workspace := range map[string]Workspace{
		"worktree without repository": {NewWorktree: true},
		"relative repository":         {Repository: "demo-app"},
		"not a repository":            {Repository: t.TempDir(), NewWorktree: true},
		"foreign worktree":            {Repository: repo, Worktree: t.TempDir()},
		"both worktree choices":       {Repository: repo, Worktree: repo, NewWorktree: true},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := local.Resolve(t.Context(), workspace); !errors.Is(err, ErrInvalidWorkspace) {
				t.Errorf("err = %v", err)
			}
		})
	}
}

func TestValidateWorktreeCommand(t *testing.T) {
	for name, command := range map[string]Command{"empty": {}, "blank": {""}, "no branch": {"git", "worktree", "add"}} {
		if command.ValidateWorktree() == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	if err := (Command{"git", "wt", "--nocd", "{branch}"}).ValidateWorktree(); err != nil {
		t.Error(err)
	}
}
