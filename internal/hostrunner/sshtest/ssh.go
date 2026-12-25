package sshtest

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	Address     = "remote-box.example.test"
	Unreachable = "unreachable.example.test"

	script = `#!/bin/sh
call=$(printf '%%s\037' "token=${CHALDEA_DEVICE_TOKEN+set}" "socket=${CHALDEA_SOCKET+set}" "$@")
printf '%%s\036' "$call" >> '%[1]s'
while [ "$1" != "--" ]; do shift; done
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
	if err := os.WriteFile(s.Binary, fmt.Appendf(nil, script, s.journal, s.Home, Unreachable), 0o700); err != nil {
		t.Fatal(err)
	}
	return s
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
