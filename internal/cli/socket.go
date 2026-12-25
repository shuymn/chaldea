package cli

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

const (
	SocketName = "chaldea.sock"

	longestSocketPath = 100
	probeTimeout      = time.Second
)

type socketListener struct {
	*net.UnixListener
	path   string
	bound  os.FileInfo
	closed sync.Once
	err    error
}

func Listen(ctx context.Context, path string) (net.Listener, error) {
	if err := vacate(ctx, path); err != nil {
		return nil, err
	}
	staging, err := os.MkdirTemp(filepath.Dir(path), ".socket-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(staging)
	staged := filepath.Join(staging, "s")
	var listener *net.UnixListener
	if err := withShortPath(staged, func(short string) (err error) {
		listener, err = net.ListenUnix("unix", &net.UnixAddr{Name: short, Net: "unix"})
		return err
	}); err != nil {
		return nil, err
	}
	listener.SetUnlinkOnClose(false)
	bound, err := expose(staged, path)
	if err != nil {
		return nil, errors.Join(err, listener.Close())
	}
	return &socketListener{UnixListener: listener, path: path, bound: bound}, nil
}

func expose(staged, path string) (os.FileInfo, error) {
	if err := os.Chmod(staged, 0o600); err != nil {
		return nil, err
	}
	if err := os.Rename(staged, path); err != nil {
		return nil, err
	}
	return os.Lstat(path)
}

func (l *socketListener) Close() error {
	l.closed.Do(func() {
		l.err = l.UnixListener.Close()
		if current, err := os.Lstat(l.path); err == nil && os.SameFile(current, l.bound) {
			l.err = errors.Join(l.err, os.Remove(l.path))
		}
	})
	return l.err
}

func vacate(ctx context.Context, path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode().Type() != fs.ModeSocket {
		return fmt.Errorf("%s exists and is not a socket", path)
	}
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	conn, err := Dial(ctx, path)
	if err == nil {
		conn.Close()
		return fmt.Errorf("another daemon is listening on %s", path)
	}
	if !errors.Is(err, syscall.ECONNREFUSED) {
		return err
	}
	return os.Remove(path)
}

func Dial(ctx context.Context, path string) (conn net.Conn, err error) {
	err = withShortPath(path, func(short string) error {
		var dialer net.Dialer
		conn, err = dialer.DialContext(ctx, "unix", short)
		return err
	})
	return conn, err
}

func withShortPath(path string, use func(string) error) error {
	if len(path) <= longestSocketPath {
		return use(path)
	}
	directory, err := os.MkdirTemp("/tmp", "chaldea-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(directory)
	alias := filepath.Join(directory, "d")
	if err := os.Symlink(filepath.Dir(path), alias); err != nil {
		return err
	}
	return use(filepath.Join(alias, filepath.Base(path)))
}
