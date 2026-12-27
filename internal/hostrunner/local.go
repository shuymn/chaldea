package hostrunner

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

var terminalEnviron = []string{"TERM=xterm-256color", "COLORTERM=truecolor"}

type local struct {
	runner *Runner
	host   store.Host
}

func (local) command(ctx context.Context, dir string, command Command) *exec.Cmd {
	cmd := exec.CommandContext(ctx, command[0], command[1:]...)
	cmd.Dir = dir
	cmd.Env = config.ChildEnviron(cmd.Environ())
	return cmd
}

func (l local) repositories(ctx context.Context, command Command) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	output, err := capture(l.command(ctx, "", command))
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, fmt.Errorf("list repositories: %w", err)
	}
	return slices.DeleteFunc(absoluteLines(output), isLinkedCheckout), nil
}

func isLinkedCheckout(path string) bool {
	info, err := os.Stat(filepath.Join(path, ".git"))
	return err == nil && !info.IsDir()
}

func (l local) scratchDir() string {
	directory := l.host.ScratchDir
	if directory == "" {
		return l.runner.DefaultScratchDir()
	}
	if home, err := os.UserHomeDir(); err == nil && !filepath.IsAbs(directory) {
		return filepath.Join(home, directory)
	}
	return directory
}

func (l local) scratch(context.Context) (string, error) {
	directory := l.scratchDir()
	return directory, os.MkdirAll(directory, 0o700)
}

func (l local) worktrees(context.Context) (string, error) {
	return filepath.Join(l.runner.DataDir, "worktrees"), nil
}

func (local) agent(process Process) (*exec.Cmd, error) {
	cmd := exec.Command(process.Target.Command, process.Target.Args...)
	cmd.Dir = process.Cwd
	environ := append(os.Environ(), "PWD="+process.Cwd)
	for name, value := range process.Target.Env {
		environ = append(environ, name+"="+value)
	}
	cmd.Env = config.ChildEnviron(environ)
	return cmd, nil
}

func (local) shell(process Process) *exec.Cmd {
	cmd := exec.Command(loginShell(), "-l")
	cmd.Dir = process.Cwd
	cmd.Env = config.ChildEnviron(slices.Concat(os.Environ(), []string{"PWD=" + process.Cwd}, terminalEnviron))
	return cmd
}

func loginShell() string {
	if shell := os.Getenv("SHELL"); filepath.IsAbs(shell) {
		if _, err := exec.LookPath(shell); err == nil {
			return shell
		}
	}
	if runtime.GOOS == "darwin" {
		return "/bin/zsh"
	}
	return "/bin/sh"
}
