package hostrunner

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/shuymn/chaldea/internal/config"
)

const (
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

type Local struct {
	scratchDir   string
	worktreesDir string
	commands     func(context.Context) (Commands, error)
}

func NewLocal(dataDir string, commands func(context.Context) (Commands, error)) *Local {
	return &Local{
		scratchDir:   filepath.Join(dataDir, "scratch"),
		worktreesDir: filepath.Join(dataDir, "worktrees"),
		commands:     commands,
	}
}

func (l *Local) ScratchDir() string { return l.scratchDir }

func (l *Local) Repositories(ctx context.Context) ([]Repository, error) {
	commands, err := l.commands(ctx)
	if err != nil {
		return nil, err
	}
	command := commands.Repositories
	if command == nil {
		command = defaultRepositoryCommand
	}
	repositories := []Repository{}
	output, err := run(ctx, "", command)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return repositories, nil
	}
	for line := range strings.Lines(output) {
		path := strings.TrimSpace(line)
		if filepath.IsAbs(path) && !isLinkedCheckout(path) {
			repositories = append(repositories, Repository{Path: path, Name: displayName(path)})
		}
	}
	return repositories, nil
}

func isLinkedCheckout(path string) bool {
	info, err := os.Stat(filepath.Join(path, ".git"))
	return err == nil && !info.IsDir()
}

func displayName(path string) string {
	owner := filepath.Base(filepath.Dir(path))
	if owner == string(filepath.Separator) {
		return filepath.Base(path)
	}
	return owner + "/" + filepath.Base(path)
}

func (l *Local) Worktrees(ctx context.Context, repository string) ([]Worktree, error) {
	if !filepath.IsAbs(repository) {
		return nil, fmt.Errorf("%w: repository must be an absolute path", ErrInvalidWorkspace)
	}
	output, err := run(ctx, "", Command{"git", "-C", repository, "worktree", "list", "--porcelain"})
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidWorkspace, err)
	}
	return parseWorktrees(output), nil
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

func (l *Local) Resolve(ctx context.Context, workspace Workspace) (Location, error) {
	if workspace.Repository == "" {
		if workspace.Worktree != "" || workspace.NewWorktree {
			return Location{}, fmt.Errorf("%w: a worktree needs a repository", ErrInvalidWorkspace)
		}
		return Location{Cwd: l.scratchDir}, os.MkdirAll(l.scratchDir, 0o700)
	}
	if workspace.Worktree != "" && workspace.NewWorktree {
		return Location{}, fmt.Errorf("%w: choose either an existing or a new worktree", ErrInvalidWorkspace)
	}
	if workspace.NewWorktree {
		return l.createWorktree(ctx, workspace.Repository)
	}

	worktrees, err := l.Worktrees(ctx, workspace.Repository)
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
	branch, err := run(ctx, "", Command{"git", "-C", workspace.Repository, "branch", "--show-current"})
	if err != nil {
		return Location{}, fmt.Errorf("%w: %w", ErrInvalidWorkspace, err)
	}
	return Location{Cwd: filepath.Clean(workspace.Repository), Branch: strings.TrimSpace(branch)}, nil
}

func (l *Local) createWorktree(ctx context.Context, repository string) (Location, error) {
	if _, err := l.Worktrees(ctx, repository); err != nil {
		return Location{}, err
	}
	commands, err := l.commands(ctx)
	if err != nil {
		return Location{}, err
	}
	command := commands.Worktree
	if command == nil {
		command = defaultWorktreeCommand
	}
	name := strings.ToLower(rand.Text()[:8])
	branch := branchNamespace + name
	expand := strings.NewReplacer(
		branchPlaceholder, branch,
		pathPlaceholder, filepath.Join(l.worktreesDir, filepath.Base(repository)+"-"+name),
		repositoryPlaceholder, repository,
	)
	expanded := make(Command, len(command))
	for i, argument := range command {
		expanded[i] = expand.Replace(argument)
	}
	if _, err := run(ctx, repository, expanded); err != nil {
		return Location{}, fmt.Errorf("create worktree: %w", err)
	}

	worktrees, err := l.Worktrees(ctx, repository)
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

func run(ctx context.Context, dir string, command Command) (string, error) {
	if err := command.Validate(); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, command[0], command[1:]...)
	cmd.Dir = dir
	cmd.Env = config.ChildEnviron(cmd.Environ())
	cmd.WaitDelay = outputWaitDelay
	output, err := cmd.Output()
	if exit := (*exec.ExitError)(nil); errors.As(err, &exit) {
		return "", fmt.Errorf("%s: %w: %s", command[0], err, strings.TrimSpace(string(exit.Stderr)))
	}
	if err != nil {
		return "", fmt.Errorf("%s: %w", command[0], err)
	}
	return string(output), nil
}
