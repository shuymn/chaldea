package pty

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	sweepStage    = 150 * time.Millisecond
	sweepFinal    = 2 * time.Second
	sweepInterval = 5 * time.Millisecond
)

type Size struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

const maxDimension = 1<<16 - 1

func (s Size) valid() bool {
	return s.Cols > 0 && s.Rows > 0 && s.Cols <= maxDimension && s.Rows <= maxDimension
}

func (s Size) winsize() *unix.Winsize {
	return &unix.Winsize{Col: uint16(s.Cols), Row: uint16(s.Rows)}
}

type PTY struct {
	master  *os.File
	session int
	device  uint64
	exited  chan struct{}
	code    int
	swept   sync.Once
}

func Start(cmd *exec.Cmd, size Size) (*PTY, error) {
	if !size.valid() {
		return nil, fmt.Errorf("invalid terminal size %dx%d", size.Cols, size.Rows)
	}
	master, slave, err := openPair()
	if err != nil {
		return nil, fmt.Errorf("open terminal: %w", err)
	}
	defer slave.Close()
	p := &PTY{master: master, exited: make(chan struct{})}
	if err := p.start(cmd, slave, size); err != nil {
		return nil, errors.Join(err, master.Close())
	}
	return p, nil
}

func (p *PTY) start(cmd *exec.Cmd, slave *os.File, size Size) error {
	var stat unix.Stat_t
	if err := unix.Fstat(int(slave.Fd()), &stat); err != nil {
		return err
	}
	p.device = uint64(stat.Rdev)
	if err := unix.IoctlSetWinsize(int(slave.Fd()), unix.TIOCSWINSZ, size.winsize()); err != nil {
		return err
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	if err := cmd.Start(); err != nil {
		return err
	}
	p.session = cmd.Process.Pid
	go func() {
		cmd.Wait()
		p.code = exitCode(cmd.ProcessState)
		close(p.exited)
	}()
	return nil
}

func exitCode(state *os.ProcessState) int {
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return 128 + int(status.Signal())
	}
	return state.ExitCode()
}

func (p *PTY) Read(b []byte) (int, error) { return p.master.Read(b) }

func (p *PTY) Write(b []byte) (int, error) { return p.master.Write(b) }

func (p *PTY) Exited() <-chan struct{} { return p.exited }

func (p *PTY) ExitCode() int {
	<-p.exited
	return p.code
}

func (p *PTY) Resize(size Size) error {
	if !size.valid() {
		return nil
	}
	return p.control(func(fd int) error { return unix.IoctlSetWinsize(fd, unix.TIOCSWINSZ, size.winsize()) })
}

func (p *PTY) discardInput() error {
	return p.control(func(fd int) error {
		modes, err := unix.IoctlGetTermios(fd, getTermios)
		if err != nil {
			return err
		}
		if modes.Lflag&unix.ISIG == 0 || modes.Lflag&unix.NOFLSH != 0 || modes.Cc[unix.VINTR] != interrupt {
			return nil
		}
		return flushInput(fd)
	})
}

func (p *PTY) control(use func(fd int) error) error {
	raw, err := p.master.SyscallConn()
	if err != nil {
		return err
	}
	var failure error
	if err := raw.Control(func(fd uintptr) { failure = use(int(fd)) }); err != nil {
		return err
	}
	return failure
}

func (p *PTY) Stop() { p.swept.Do(p.sweep) }

func (p *PTY) Close() error {
	p.Stop()
	err := p.master.Close()
	<-p.exited
	return err
}

type process struct {
	pid    int
	pgid   int
	device uint64
}

func (p *PTY) owns(candidate process) bool {
	if candidate.device == p.device {
		return true
	}
	session, err := unix.Getsid(candidate.pid)
	return err == nil && session == p.session
}

func (p *PTY) members(seen map[int]bool) (attached []process, exiting bool) {
	running, err := processes()
	if err != nil {
		return []process{{pid: p.session, pgid: p.session}}, false
	}
	for _, candidate := range running {
		switch {
		case candidate.pid == os.Getpid():
		case p.owns(candidate):
			seen[candidate.pid] = true
			attached = append(attached, candidate)
		case seen[candidate.pid]:
			exiting = true
		}
	}
	return attached, exiting
}

func (p *PTY) sweep() {
	seen := map[int]bool{}
	for _, stage := range []struct {
		signal syscall.Signal
		grace  time.Duration
	}{{syscall.SIGHUP, sweepStage}, {syscall.SIGTERM, sweepStage}, {syscall.SIGKILL, sweepFinal}} {
		deadline := time.Now().Add(stage.grace)
		signalled := map[process]bool{}
		for {
			attached, exiting := p.members(seen)
			if len(attached) == 0 && !exiting {
				return
			}
			for _, member := range attached {
				if !signalled[member] {
					signalled[member] = true
					member.signal(stage.signal)
				}
			}
			if time.Now().After(deadline) {
				break
			}
			time.Sleep(sweepInterval)
		}
	}
}

func (m process) signal(signal syscall.Signal) {
	if m.pgid > 1 && m.pgid != syscall.Getpgrp() {
		syscall.Kill(-m.pgid, signal)
	}
	syscall.Kill(m.pid, signal)
}
