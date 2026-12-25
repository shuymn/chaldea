package pty

import (
	"bytes"
	"errors"
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	nameBytes   = 128
	zombieState = 5
	readSide    = 1
	getTermios  = unix.TIOCGETA
)

func openPair() (master, slave *os.File, err error) {
	fd, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_CLOEXEC|unix.O_NOCTTY|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	defer func() {
		if err != nil {
			unix.Close(fd)
		}
	}()
	if err := unix.IoctlSetInt(fd, unix.TIOCPTYGRANT, 0); err != nil {
		return nil, nil, err
	}
	if err := unix.IoctlSetInt(fd, unix.TIOCPTYUNLK, 0); err != nil {
		return nil, nil, err
	}
	name, err := slaveName(fd)
	if err != nil {
		return nil, nil, err
	}
	slave, err = os.OpenFile(name, os.O_RDWR|unix.O_NOCTTY, 0)
	if err != nil {
		return nil, nil, err
	}
	return os.NewFile(uintptr(fd), "/dev/ptmx"), slave, nil
}

func flushInput(master int) error {
	return unix.IoctlSetPointerInt(master, unix.TIOCFLUSH, readSide)
}

func slaveName(fd int) (string, error) {
	var name [nameBytes]byte
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), unix.TIOCPTYGNAME, uintptr(unsafe.Pointer(&name[0]))); errno != 0 {
		return "", errno
	}
	end := bytes.IndexByte(name[:], 0)
	if end <= 0 {
		return "", errors.New("terminal has no name")
	}
	return string(name[:end]), nil
}

func processes() ([]process, error) {
	entries, err := unix.SysctlKinfoProcSlice("kern.proc.uid", os.Getuid())
	if err != nil {
		return nil, err
	}
	running := make([]process, 0, len(entries))
	for _, entry := range entries {
		if entry.Proc.P_stat != zombieState {
			running = append(running, process{
				pid: int(entry.Proc.P_pid), pgid: int(entry.Eproc.Pgid), device: uint64(entry.Eproc.Tdev),
			})
		}
	}
	return running, nil
}
