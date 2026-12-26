package sshtest

import (
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const (
	Address     = "remote-box.example.test"
	Unreachable = "unreachable.example.test"

	script = `#!/bin/sh
call=$(printf '%%s\037' "token=${CHALDEA_DEVICE_TOKEN+set}" "socket=${CHALDEA_SOCKET+set}" "$@")
printf '%%s\036' "$call" >> '%[1]s'
while [ "$1" != "--" ]; do
  if [ "$1" = "-R" ]; then
    if [ -e '%[4]s/refused' ]; then
      echo "Warning: remote port forwarding failed for listen port 0" >&2
    else
      printf '%%s' "${2##*:}" > '%[4]s/forwarded'
      echo "Allocated port $(cat '%[4]s/allocated') for remote forward to 127.0.0.1:${2##*:}" >&2
    fi
  fi
  shift
done
shift
if [ "$1" = '%[3]s' ]; then echo "connect to host $1: connection refused" >&2; exit 255; fi
shift
cd '%[2]s' || exit 1
exec env -i HOME='%[2]s' SHELL=/bin/sh PATH="$PATH" REMOTE=1 /bin/sh -c "$*"
`
)

type SSH struct {
	t       testing.TB
	Binary  string
	Home    string
	journal string

	RemotePort int
}

type Call struct {
	Environment []string
	Options     []string
	Address     string
	Command     string
}

func Install(t testing.TB) *SSH {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s := &SSH{t: t, Binary: filepath.Join(root, "ssh"), Home: filepath.Join(root, "remote home"), journal: filepath.Join(root, "journal")}
	if err := os.Mkdir(s.Home, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.Binary, fmt.Appendf(nil, script, s.journal, s.Home, Unreachable, root), 0o700); err != nil {
		t.Fatal(err)
	}
	s.forward(root)
	return s
}

func (s *SSH) RefuseForwarding() {
	s.t.Helper()
	if err := os.WriteFile(filepath.Join(filepath.Dir(s.Binary), "refused"), nil, 0o600); err != nil {
		s.t.Fatal(err)
	}
}

func (s *SSH) forward(root string) {
	s.t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		s.t.Fatal(err)
	}
	s.t.Cleanup(func() { listener.Close() })
	s.RemotePort = listener.Addr().(*net.TCPAddr).Port
	if err := os.WriteFile(filepath.Join(root, "allocated"), []byte(strconv.Itoa(s.RemotePort)), 0o600); err != nil {
		s.t.Fatal(err)
	}
	go func() {
		for {
			accepted, err := listener.Accept()
			if err != nil {
				return
			}
			go relay(accepted, filepath.Join(root, "forwarded"))
		}
	}()
}

func relay(accepted net.Conn, destination string) {
	defer accepted.Close()
	port, err := os.ReadFile(destination)
	if err != nil {
		return
	}
	target, err := net.Dial("tcp", "127.0.0.1:"+string(port))
	if err != nil {
		return
	}
	defer target.Close()
	go func() {
		defer target.Close()
		io.Copy(target, accepted)
	}()
	io.Copy(accepted, target)
}

func (s *SSH) Calls() []Call {
	s.t.Helper()
	content, err := os.ReadFile(s.journal)
	if err != nil {
		s.t.Fatal(err)
	}
	var calls []Call
	for record := range strings.SplitSeq(strings.TrimSuffix(string(content), "\x1e"), "\x1e") {
		fields := strings.Split(strings.TrimSuffix(record, "\x1f"), "\x1f")
		call := Call{Environment: fields[:2]}
		options, rest := fields[2:], []string(nil)
		for i, option := range options {
			if option == "--" {
				options, rest = options[:i], options[i+1:]
				break
			}
		}
		if len(rest) != 2 {
			s.t.Fatalf("ssh was called with %q", fields)
		}
		call.Options, call.Address, call.Command = options, rest[0], rest[1]
		calls = append(calls, call)
	}
	return calls
}
