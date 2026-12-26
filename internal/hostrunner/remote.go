package hostrunner

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path"
	"regexp"
	"slices"
	"strings"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	defaultRemoteScratch = ".chaldea/scratch"
	remoteWorktrees      = ".chaldea/worktrees"
	commandNotFound      = 127
)

var environmentName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

type remote struct {
	binary string
	host   store.Host
}

func (r remote) batch(ctx context.Context, script string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, r.binary, r.batchArguments(script)...)
	cmd.Env = config.IsolatedEnviron(os.Environ())
	return cmd
}

func (r remote) batchArguments(script string, options ...string) []string {
	return slices.Concat([]string{"-T", "-o", "BatchMode=yes"}, options, []string{"--", r.host.Address, posix(script)})
}

func forwardOptions(process Process) []string {
	if !process.forwardsMCP() {
		return nil
	}
	return []string{
		"-o", "LogLevel=INFO", "-o", "ExitOnForwardFailure=no",
		"-o", "ControlMaster=no", "-o", "ControlPath=none",
		"-R", fmt.Sprintf("127.0.0.1:0:127.0.0.1:%d", process.MCPPort),
	}
}

func posix(script string) string { return "exec /bin/sh -c " + quote(script) }

func (r remote) command(ctx context.Context, dir string, command Command) *exec.Cmd {
	script := "exec " + quoteAll(command)
	if dir != "" {
		script = "cd -- " + quote(dir) + " && " + script
	}
	return r.batch(ctx, script)
}

func (r remote) repositories(ctx context.Context, command Command) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	output, err := capture(r.batch(ctx, "paths=$("+quoteAll(command)+`) || exit
printf '%s\n' "$paths" | while IFS= read -r p; do
case "$p" in /*) if test -d "$p/.git" || test ! -e "$p/.git"; then printf '%s\n' "$p"; fi ;; esac
done`))
	if exit := (*exec.ExitError)(nil); errors.As(err, &exit) && exit.ExitCode() == commandNotFound {
		err = errors.Join(exec.ErrNotFound, err)
	}
	if err != nil {
		return nil, fmt.Errorf("list repositories on %s: %w", r.host.Name, err)
	}
	return absoluteLines(output), nil
}

func (r remote) scratch(ctx context.Context) (string, error) {
	directory := r.host.ScratchDir
	if directory == "" {
		directory = defaultRemoteScratch
	}
	return r.directory(ctx, directory)
}

func (r remote) worktrees(ctx context.Context) (string, error) {
	return r.directory(ctx, remoteWorktrees)
}

func (r remote) directory(ctx context.Context, directory string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	target := quote(directory)
	if !path.IsAbs(directory) {
		target = `"$HOME"/` + target
	}
	output, err := capture(r.batch(ctx, "umask 077 && mkdir -p -- "+target+" && cd -- "+target+" && pwd"))
	if err != nil {
		return "", fmt.Errorf("prepare %s on %s: %w", directory, r.host.Name, err)
	}
	paths := absoluteLines(output)
	if len(paths) == 0 {
		return "", fmt.Errorf("prepare %s on %s: no directory was reported", directory, r.host.Name)
	}
	return paths[len(paths)-1], nil
}

func (r remote) agent(process Process) (*exec.Cmd, error) {
	if process.Target.Command == "" {
		return nil, errors.New("target has no command")
	}
	script := "cd -- " + quote(process.Cwd) + " && "
	for _, name := range slices.Sorted(maps.Keys(process.Target.Env)) {
		if name == config.DeviceTokenVariable {
			continue
		}
		if !environmentName.MatchString(name) {
			return nil, fmt.Errorf("environment variable %q cannot be passed to %s", name, r.host.Name)
		}
		script += "export " + name + "=" + quote(process.Target.Env[name]) + " && "
	}
	script += "exec " + quoteAll(append([]string{process.Target.Command}, process.Target.Args...))
	cmd := exec.Command(r.binary, r.batchArguments(script, forwardOptions(process)...)...)
	cmd.Env = config.IsolatedEnviron(os.Environ())
	return cmd, nil
}

func (r remote) shell(process Process) *exec.Cmd {
	script := "cd -- " + quote(process.Cwd) + " && " + strings.Join(terminalEnviron, " ") + ` exec "${SHELL:-/bin/sh}" -l`
	cmd := exec.Command(r.binary, "-tt", "--", r.host.Address, posix(script))
	cmd.Env = append(config.IsolatedEnviron(os.Environ()), terminalEnviron...)
	return cmd
}

func (r remote) read(ctx context.Context, path string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	output, err := capture(r.batch(ctx, fmt.Sprintf("test -f %[1]s && exec head -c %[2]d %[1]s", quote(path), MaxFileBytes+1)))
	return []byte(output), err
}

func quote(argument string) string {
	return "'" + strings.ReplaceAll(argument, "'", `'\''`) + "'"
}

func quoteAll(arguments []string) string {
	quoted := make([]string, len(arguments))
	for i, argument := range arguments {
		quoted[i] = quote(argument)
	}
	return strings.Join(quoted, " ")
}
