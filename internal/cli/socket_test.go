package cli

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestStaleSocketIsReplacedAndOtherFilesAreKept(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, SocketName)
	var stale *net.UnixListener
	if err := withShortPath(path, func(short string) (err error) {
		stale, err = net.ListenUnix("unix", &net.UnixAddr{Name: short, Net: "unix"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	stale.SetUnlinkOnClose(false)
	if err := stale.Close(); err != nil {
		t.Fatal(err)
	}
	listener, err := Listen(path)
	if err != nil {
		t.Fatal(err)
	}
	if connection, err := Dial(t.Context(), path); err != nil {
		t.Errorf("replaced socket = %v", err)
	} else {
		connection.Close()
	}
	if err := os.Rename(path, path+".moved"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("notes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := listener.Close(); err != nil {
		t.Error(err)
	}
	if _, err := Listen(path); err == nil {
		t.Error("a regular file was replaced by a socket")
	}
	if content, err := os.ReadFile(path); err != nil || string(content) != "notes" {
		t.Errorf("file = %q, %v", content, err)
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 2 {
		t.Errorf("entries = %v, %v", entries, err)
	}
}
