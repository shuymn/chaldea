package hostrunner

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	WholeFile = -1

	homeDirectory = "~"

	remoteDirectory = "directory"
	remoteMissing   = "missing"
	remoteIrregular = "irregular"
	remoteMark      = '\x1e'
)

var (
	ErrFileNotFound = errors.New("file not found")

	errIrregularFile = errors.New("not a regular file")
)

type File struct {
	io.ReadCloser
	Path      string
	Size      int64
	Directory bool
}

func (f *File) Name() string { return filepath.Base(f.Path) }

func (f *File) Content() ([]byte, error) {
	content := make([]byte, f.Size)
	_, err := io.ReadFull(f, content)
	return content, err
}

func rooted(path string) bool {
	return filepath.IsAbs(path) || path == homeDirectory || strings.HasPrefix(path, homeDirectory+"/")
}

func ResolvePath(directory, path string) string {
	if path == "" || rooted(path) {
		return path
	}
	return filepath.Join(directory, path)
}

func (h *HostRunner) OpenFile(ctx context.Context, path string, limit int64) (*File, error) {
	if !rooted(path) {
		return nil, fmt.Errorf("%w: file must be an absolute path", ErrInvalidWorkspace)
	}
	file, err := h.open(ctx, path, limit)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, path)
	case errors.Is(err, errIrregularFile), errors.Is(err, fs.ErrPermission):
		return nil, fmt.Errorf("%w: %w", ErrInvalidWorkspace, err)
	case err != nil:
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	return file, nil
}

func withholds(size, limit int64) bool { return limit != WholeFile && size > limit }

func (local) open(_ context.Context, path string, limit int64) (*File, error) {
	if !filepath.IsAbs(path) {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, err
		}
		path = filepath.Join(home, strings.TrimPrefix(path, homeDirectory))
	}
	path = filepath.Clean(path)
	info, err := os.Stat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, fs.ErrNotExist
	}
	if err != nil {
		return nil, err
	}
	switch {
	case info.IsDir():
		return &File{ReadCloser: io.NopCloser(strings.NewReader("")), Path: path, Directory: true}, nil
	case !info.Mode().IsRegular():
		return nil, errIrregularFile
	case withholds(info.Size(), limit):
		return &File{ReadCloser: io.NopCloser(strings.NewReader("")), Path: path, Size: info.Size()}, nil
	}
	content, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	return &File{ReadCloser: content, Path: path, Size: info.Size()}, nil
}

func (r remote) open(ctx context.Context, path string, limit int64) (*File, error) {
	ctx, cancel := context.WithCancel(ctx)
	script := fmt.Sprintf(`f=%s limit=%d
case "$f" in "~") f=$HOME ;; "~/"*) f=$HOME/${f#"~/"} ;; esac
report() { printf '\036%%s\n%%s\000' "$1" "$f"; }
if test -d "$f"; then report %s; exit; fi
if test ! -e "$f"; then report %s; exit; fi
if test ! -f "$f"; then report %s; exit; fi
size=$(wc -c < "$f") || exit
report "$((size))"
if test "$limit" -lt 0 || test "$size" -le "$limit"; then exec cat -- "$f"; fi`,
		quote(path), limit, remoteDirectory, remoteMissing, remoteIrregular)
	cmd := r.batch(ctx, script)
	cmd.WaitDelay = outputWaitDelay
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		cancel()
		return nil, err
	}
	content := &remoteContent{Reader: bufio.NewReader(stdout), cmd: cmd, cancel: cancel}
	if _, err := content.ReadString(remoteMark); err != nil {
		return nil, fmt.Errorf("%w: %s", content.failure(err), strings.TrimSpace(stderr.String()))
	}
	report, err := content.ReadString('\n')
	if err != nil {
		return nil, content.failure(err)
	}
	resolved, err := content.ReadString(0)
	if err != nil {
		return nil, content.failure(err)
	}
	resolved = filepath.Clean(strings.TrimSuffix(resolved, "\x00"))
	switch report = strings.TrimSpace(report); report {
	case remoteDirectory:
		return &File{ReadCloser: content, Path: resolved, Directory: true}, nil
	case remoteMissing:
		return nil, content.failure(fs.ErrNotExist)
	case remoteIrregular:
		return nil, content.failure(errIrregularFile)
	}
	size, err := strconv.ParseInt(report, 10, 64)
	if err != nil {
		return nil, content.failure(err)
	}
	return &File{ReadCloser: content, Path: resolved, Size: size}, nil
}

type remoteContent struct {
	*bufio.Reader
	cmd    *exec.Cmd
	cancel context.CancelFunc
}

func (c *remoteContent) failure(cause error) error {
	if errors.Is(cause, io.EOF) {
		defer c.cancel()
		if err := c.cmd.Wait(); err != nil {
			return err
		}
		return io.ErrUnexpectedEOF
	}
	return errors.Join(cause, c.Close())
}

func (c *remoteContent) Close() error {
	c.cancel()
	err := c.cmd.Wait()
	if errors.As(err, new(*exec.ExitError)) || errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}
