package hostrunner

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	commandName  = "chaldea"
	pathVariable = "PATH"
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
		return filepath.Join(l.runner.DataDir, "scratch")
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

func (l local) environ(process Process, extra []string) []string {
	environ := config.IsolatedEnviron(os.Environ())
	if l.runner.Socket != "" {
		environ = append(environ, config.SocketVariable+"="+l.runner.Socket)
	}
	if process.SessionID != "" {
		environ = append(environ, config.SessionVariable+"="+process.SessionID)
	}
	environ = append(environ, extra...)
	if bin := l.runner.bin(); bin != "" {
		environ = append(environ, pathVariable+"="+prepended(bin, environ))
	}
	return config.ChildEnviron(environ)
}

func prepended(directory string, environ []string) string {
	for _, entry := range slices.Backward(environ) {
		if path, found := strings.CutPrefix(entry, pathVariable+"="); found && path != "" {
			return directory + string(filepath.ListSeparator) + path
		}
	}
	return directory
}

func (r *Runner) linkExecutable() string {
	executable, err := os.Executable()
	if r.DataDir == "" || err != nil {
		return ""
	}
	directory := filepath.Join(r.DataDir, "bin")
	if err := replaceLink(directory, executable); err != nil {
		slog.Warn("the chaldea command could not be linked", "error", err)
		return ""
	}
	return directory
}

func replaceLink(directory, executable string) error {
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return err
	}
	link := filepath.Join(directory, commandName)
	if target, err := os.Readlink(link); err == nil && target == executable {
		return nil
	}
	pending := filepath.Join(directory, "."+commandName+"-"+rand.Text())
	if err := os.Symlink(executable, pending); err != nil {
		return err
	}
	if err := os.Rename(pending, link); err != nil {
		return errors.Join(err, os.Remove(pending))
	}
	return nil
}

func (l local) agent(process Process) (*exec.Cmd, error) {
	cmd := exec.Command(process.Target.Command, process.Target.Args...)
	cmd.Dir = process.Cwd
	extra := []string{"PWD=" + process.Cwd}
	for name, value := range process.Target.Env {
		extra = append(extra, name+"="+value)
	}
	cmd.Env = l.environ(process, extra)
	return cmd, nil
}

func (l local) shell(process Process) *exec.Cmd {
	cmd := exec.Command(loginShell(), "-l")
	cmd.Dir = process.Cwd
	cmd.Env = l.environ(process, append([]string{"PWD=" + process.Cwd}, terminalEnviron...))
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

func (local) read(_ context.Context, path string) ([]byte, error) {
	if info, err := os.Stat(path); err != nil {
		return nil, err
	} else if !info.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return io.ReadAll(io.LimitReader(file, MaxFileBytes+1))
}
