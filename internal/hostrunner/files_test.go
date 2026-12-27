package hostrunner

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/shuymn/chaldea/internal/hostrunner/sshtest"
	"github.com/shuymn/chaldea/internal/store"
)

func TestFilesOpenTheSameWayOnEveryHost(t *testing.T) {
	ssh := sshtest.Install(t)
	t.Setenv("HOME", ssh.Home)
	r := New(Options{DataDir: t.TempDir(), SSHBinary: ssh.Binary, Hosts: func(_ context.Context, id string) (store.Host, error) {
		if id == "" {
			return store.LocalHost, nil
		}
		return store.Host{ID: id, Name: id, Address: id}, nil
	}})
	directory := filepath.Join(ssh.Home, "it's a \"dir\"")
	if err := os.Mkdir(filepath.Join(ssh.Home, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0o700); err != nil {
		t.Fatal(err)
	}
	archive := append([]byte("PK\x03\x04\x00\x1e\n\r\xff"), bytes.Repeat([]byte{0, 1, 2, 0x1e}, 1<<20)...)
	contents := map[string][]byte{"-n.txt": []byte("one\ntwo\n"), "empty": {}, "日本 語.zip": archive}
	for name, content := range contents {
		if err := os.WriteFile(filepath.Join(directory, name), content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"", sshtest.Address} {
		host, err := r.Host(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		for name, want := range contents {
			file, err := host.OpenFile(t.Context(), directory+"/./"+name, WholeFile)
			if err != nil {
				t.Fatalf("%s on %q: %v", name, id, err)
			}
			got, err := file.Content()
			if err := errors.Join(err, file.Close()); err != nil || !bytes.Equal(got, want) || file.Size != int64(len(want)) || file.Name() != name || file.Path != filepath.Join(directory, name) {
				t.Errorf("%s on %q = %d bytes of %d, %v", name, id, len(got), file.Size, err)
			}
		}
		for path, want := range map[string]string{
			"~/" + filepath.Base(directory) + "/-n.txt": filepath.Join(directory, "-n.txt"),
			"~/x/../" + filepath.Base(directory):        directory,
			"~":                                         ssh.Home,
		} {
			file, err := host.OpenFile(t.Context(), path, WholeFile)
			if err != nil {
				t.Errorf("%s on %q: %v", path, id, err)
			} else if file.Path != want || file.Directory != (want != filepath.Join(directory, "-n.txt")) || file.Close() != nil {
				t.Errorf("%s on %q = %+v", path, id, file)
			}
		}
		inspected, err := host.OpenFile(t.Context(), filepath.Join(directory, "日本 語.zip"), 1024)
		if err != nil {
			t.Fatal(err)
		}
		if rest, err := io.ReadAll(inspected); len(rest) != 0 || err != nil || inspected.Size != int64(len(archive)) || inspected.Close() != nil {
			t.Errorf("inspecting on %q transferred %d bytes, %v", id, len(rest), err)
		}
		partial, err := host.OpenFile(t.Context(), filepath.Join(directory, "日本 語.zip"), WholeFile)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := partial.Read(make([]byte, 16)); err != nil || partial.Close() != nil {
			t.Errorf("an abandoned file on %q = %v", id, err)
		}
		folder, err := host.OpenFile(t.Context(), directory, WholeFile)
		if err != nil || !folder.Directory || folder.Close() != nil {
			t.Errorf("a directory on %q = %+v, %v", id, folder, err)
		}
		for path, want := range map[string]error{
			filepath.Join(directory, "missing"): ErrFileNotFound, "relative": ErrInvalidWorkspace, "~other/x": ErrInvalidWorkspace, "~/missing": ErrFileNotFound, "/dev/null": ErrInvalidWorkspace,
		} {
			if _, err := host.OpenFile(t.Context(), path, WholeFile); !errors.Is(err, want) {
				t.Errorf("%s on %q = %v", path, id, err)
			}
		}
	}
	unreachable, err := r.Host(t.Context(), sshtest.Unreachable)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := unreachable.OpenFile(t.Context(), "/x", WholeFile); err == nil || !strings.Contains(err.Error(), "connection refused") {
		t.Errorf("unreachable = %v", err)
	}
}
