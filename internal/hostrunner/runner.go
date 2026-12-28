package hostrunner

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	MaxFileBytes = 8 << 20

	defaultSSHBinary = "/usr/bin/ssh"

	commandTimeout  = 2 * time.Minute
	outputWaitDelay = 2 * time.Second
	branchNamespace = "chaldea/"

	branchPlaceholder     = "{branch}"
	pathPlaceholder       = "{path}"
	repositoryPlaceholder = "{repository}"
)

var (
	ErrInvalidWorkspace = errors.New("invalid workspace")

	defaultRepositoryCommand = Command{"ghq", "list", "--full-path"}
	defaultWorktreeCommand   = Command{"git", "worktree", "add", "-b", branchPlaceholder, pathPlaceholder}
)

type Command []string

type Commands struct {
	Repositories Command
	Worktree     Command
}

func (c Command) Validate() error {
	if len(c) == 0 || c[0] == "" {
		return errors.New("command must name an executable")
	}
	return nil
}

func (c Command) ValidateWorktree() error {
	if err := c.Validate(); err != nil {
		return err
	}
	if !strings.Contains(strings.Join(c[1:], "\x00"), branchPlaceholder) {
		return fmt.Errorf("worktree command must pass %s", branchPlaceholder)
	}
	return nil
}

type Repository struct {
	Path string `json:"path"`
	Name string `json:"name"`
}

type Worktree struct {
	Path   string `json:"path"`
	Branch string `json:"branch"`
	IsMain bool   `json:"isMain"`
}

type Workspace struct {
	Repository  string
	Worktree    string
	NewWorktree bool
}

type Location struct {
	Cwd    string
	Branch string
}

type Options struct {
	DataDir   string
	SSHBinary string
	Commands  func(context.Context) (Commands, error)
	Hosts     func(ctx context.Context, id string) (store.Host, error)
}

type Runner struct {
	Options
	creatingWorktree sync.Mutex
}

func New(options Options) *Runner {
	if options.SSHBinary == "" {
		options.SSHBinary = defaultSSHBinary
	}
	return &Runner{Options: options}
}

func (r *Runner) DefaultScratchDir() string { return filepath.Join(r.DataDir, "scratch") }

func (r *Runner) ScratchDir(ctx context.Context) (string, error) {
	host, err := r.host(ctx, store.LocalHost.ID)
	return local{runner: r, host: host}.scratchDir(), err
}

func (r *Runner) host(ctx context.Context, id string) (store.Host, error) {
	if id == store.LocalHost.ID && r.Hosts == nil {
		return store.LocalHost, nil
	}
	host, err := r.Hosts(ctx, id)
	if err != nil {
		return store.Host{}, fmt.Errorf("host %q: %w", id, err)
	}
	return host, nil
}

func (r *Runner) Host(ctx context.Context, id string) (*HostRunner, error) {
	host, err := r.host(ctx, id)
	if err != nil {
		return nil, err
	}
	h := &HostRunner{host: host, preferred: r.Commands, creatingWorktree: &r.creatingWorktree, transport: remote{binary: r.SSHBinary, host: host}}
	if id == store.LocalHost.ID {
		h.transport = local{runner: r, host: host}
	}
	return h, nil
}

type transport interface {
	command(ctx context.Context, dir string, command Command) *exec.Cmd
	repositories(ctx context.Context, command Command) ([]string, error)
	scratch(ctx context.Context) (string, error)
	worktrees(ctx context.Context) (string, error)
	agent(process Process) (*exec.Cmd, error)
	shell(process Process) *exec.Cmd
	open(ctx context.Context, path string, limit int64) (*File, error)
}

type Process struct {
	SessionID string
	Cwd       string
	Target    config.Target
	MCPPort   int
}

func (p Process) forwardsMCP() bool { return p.SessionID != "" && p.MCPPort > 0 }

type HostRunner struct {
	transport
	host      store.Host
	preferred func(context.Context) (Commands, error)

	creatingWorktree *sync.Mutex
}

func (h *HostRunner) commands(ctx context.Context) (commands Commands, err error) {
	if h.preferred != nil {
		if commands, err = h.preferred(ctx); err != nil {
			return commands, err
		}
	}
	if len(h.host.RepositoryCommand) > 0 {
		commands.Repositories = h.host.RepositoryCommand
	}
	if len(h.host.WorktreeCommand) > 0 {
		commands.Worktree = h.host.WorktreeCommand
	}
	return commands, nil
}

func (h *HostRunner) Scratch(ctx context.Context) (string, error) { return h.scratch(ctx) }

func (h *HostRunner) Agent(process Process) (*exec.Cmd, error) { return h.agent(process) }

func (h *HostRunner) ReadFile(ctx context.Context, path string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	file, err := h.OpenFile(ctx, path, MaxFileBytes)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidWorkspace, err)
	}
	defer file.Close()
	switch {
	case file.Directory:
		return nil, fmt.Errorf("%w: %w", ErrInvalidWorkspace, errIrregularFile)
	case file.Size > MaxFileBytes:
		return nil, fmt.Errorf("%w: file is larger than %d bytes", ErrInvalidWorkspace, MaxFileBytes)
	}
	return file.Content()
}

func (h *HostRunner) Shell(process Process) (cmd *exec.Cmd, title string) {
	cmd = h.shell(process)
	place := h.host.Name
	if h.host.Local {
		place = filepath.Base(process.Cwd)
	}
	return cmd, filepath.Base(cmd.Path) + " · " + place
}

func (h *HostRunner) Repositories(ctx context.Context) ([]Repository, error) {
	commands, err := h.commands(ctx)
	if err != nil {
		return nil, err
	}
	command, configured := commands.Repositories, commands.Repositories != nil
	if !configured {
		command = defaultRepositoryCommand
	}
	paths, err := h.repositories(ctx, command)
	if err != nil && (configured || !errors.Is(err, exec.ErrNotFound)) {
		return nil, err
	}
	repositories := []Repository{}
	for _, path := range paths {
		repositories = append(repositories, Repository{Path: path, Name: displayName(path)})
	}
	return repositories, nil
}

func absoluteLines(output string) []string {
	var paths []string
	for line := range strings.Lines(output) {
		if path := strings.TrimSpace(line); filepath.IsAbs(path) {
			paths = append(paths, path)
		}
	}
	return paths
}

func displayName(path string) string {
	owner := filepath.Base(filepath.Dir(path))
	if owner == string(filepath.Separator) {
		return filepath.Base(path)
	}
	return owner + "/" + filepath.Base(path)
}

func (h *HostRunner) Worktrees(ctx context.Context, repository string) ([]Worktree, error) {
	if !filepath.IsAbs(repository) {
		return nil, fmt.Errorf("%w: repository must be an absolute path", ErrInvalidWorkspace)
	}
	output, err := h.run(ctx, "", Command{"git", "-C", repository, "worktree", "list", "--porcelain"})
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidWorkspace, err)
	}
	return parseWorktrees(output), nil
}

func (h *HostRunner) MainRepository(ctx context.Context, directory string) (string, error) {
	worktrees, err := h.Worktrees(ctx, directory)
	if err != nil {
		return "", err
	}
	if len(worktrees) == 0 {
		return "", fmt.Errorf("%w: %s has no usable checkout", ErrInvalidWorkspace, directory)
	}
	main := max(0, slices.IndexFunc(worktrees, func(worktree Worktree) bool { return worktree.IsMain }))
	return worktrees[main].Path, nil
}

func parseWorktrees(porcelain string) []Worktree {
	worktrees := []Worktree{}
	for index, block := range strings.Split(strings.TrimSpace(porcelain), "\n\n") {
		worktree := Worktree{IsMain: index == 0}
		usable := true
		for line := range strings.SplitSeq(block, "\n") {
			key, value, _ := strings.Cut(line, " ")
			switch key {
			case "worktree":
				worktree.Path = value
			case "branch":
				worktree.Branch = strings.TrimPrefix(value, "refs/heads/")
			case "bare", "prunable":
				usable = false
			}
		}
		if usable && worktree.Path != "" {
			worktrees = append(worktrees, worktree)
		}
	}
	return worktrees
}

func (h *HostRunner) Resolve(ctx context.Context, workspace Workspace) (Location, error) {
	if workspace.Repository == "" {
		if workspace.Worktree != "" || workspace.NewWorktree {
			return Location{}, fmt.Errorf("%w: a worktree needs a repository", ErrInvalidWorkspace)
		}
		cwd, err := h.scratch(ctx)
		return Location{Cwd: cwd}, err
	}
	if workspace.Worktree != "" && workspace.NewWorktree {
		return Location{}, fmt.Errorf("%w: choose either an existing or a new worktree", ErrInvalidWorkspace)
	}
	if workspace.NewWorktree {
		return h.createWorktree(ctx, workspace.Repository)
	}

	worktrees, err := h.Worktrees(ctx, workspace.Repository)
	if err != nil {
		return Location{}, err
	}
	if workspace.Worktree != "" {
		for _, worktree := range worktrees {
			if worktree.Path == workspace.Worktree {
				return Location{Cwd: worktree.Path, Branch: worktree.Branch}, nil
			}
		}
		return Location{}, fmt.Errorf("%w: worktree does not belong to the repository", ErrInvalidWorkspace)
	}
	branch, err := h.run(ctx, "", Command{"git", "-C", workspace.Repository, "branch", "--show-current"})
	if err != nil {
		return Location{}, fmt.Errorf("%w: %w", ErrInvalidWorkspace, err)
	}
	return Location{Cwd: filepath.Clean(workspace.Repository), Branch: strings.TrimSpace(branch)}, nil
}

func (h *HostRunner) createWorktree(ctx context.Context, repository string) (Location, error) {
	h.creatingWorktree.Lock()
	defer h.creatingWorktree.Unlock()
	if _, err := h.Worktrees(ctx, repository); err != nil {
		return Location{}, err
	}
	commands, err := h.commands(ctx)
	if err != nil {
		return Location{}, err
	}
	command := commands.Worktree
	if command == nil {
		command = defaultWorktreeCommand
	}
	directory, err := h.worktrees(ctx)
	if err != nil {
		return Location{}, err
	}
	name := strings.ToLower(rand.Text()[:8])
	branch := branchNamespace + name
	expand := strings.NewReplacer(
		branchPlaceholder, branch,
		pathPlaceholder, filepath.Join(directory, filepath.Base(repository)+"-"+name),
		repositoryPlaceholder, repository,
	)
	expanded := make(Command, len(command))
	for i, argument := range command {
		expanded[i] = expand.Replace(argument)
	}
	if _, err := h.run(ctx, repository, expanded); err != nil {
		return Location{}, fmt.Errorf("create worktree: %w", err)
	}

	worktrees, err := h.Worktrees(ctx, repository)
	if err != nil {
		return Location{}, err
	}
	for _, worktree := range worktrees {
		if worktree.Branch == branch {
			return Location{Cwd: worktree.Path, Branch: branch}, nil
		}
	}
	return Location{}, fmt.Errorf("worktree command did not create a worktree for branch %s", branch)
}

func (h *HostRunner) run(ctx context.Context, dir string, command Command) (string, error) {
	if err := command.Validate(); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	output, err := capture(h.command(ctx, dir, command))
	if err != nil {
		return "", fmt.Errorf("%s: %w", command[0], err)
	}
	return output, nil
}

func capture(cmd *exec.Cmd) (string, error) {
	cmd.WaitDelay = outputWaitDelay
	output, err := cmd.Output()
	if exit := (*exec.ExitError)(nil); errors.As(err, &exit) {
		return "", fmt.Errorf("%w: %s", err, strings.TrimSpace(string(exit.Stderr)))
	}
	return string(output), err
}
