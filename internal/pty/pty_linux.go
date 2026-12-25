package pty

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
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
	if err := unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0); err != nil {
		return nil, nil, err
	}
	number, err := unix.IoctlGetInt(fd, unix.TIOCGPTN)
	if err != nil {
		return nil, nil, err
	}
	slave, err = os.OpenFile(fmt.Sprintf("/dev/pts/%d", number), os.O_RDWR|unix.O_NOCTTY, 0)
	if err != nil {
		return nil, nil, err
	}
	return os.NewFile(uintptr(fd), "/dev/ptmx"), slave, nil
}

func processes() ([]process, error) {
	entries, err := filepath.Glob("/proc/[0-9]*/stat")
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return nil, errors.New("process table is not readable")
	}
	running := make([]process, 0, len(entries))
	for _, path := range entries {
		content, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		pid, err := strconv.Atoi(filepath.Base(filepath.Dir(path)))
		if err != nil {
			continue
		}
		if stat, ok := parseStat(string(content)); ok && stat.running() {
			running = append(running, process{pid: pid, pgid: stat.pgid, device: stat.device})
		}
	}
	return running, nil
}

type processStat struct {
	state  string
	pgid   int
	device uint64
}

func (s processStat) running() bool { return s.state != "Z" && s.state != "X" }

func parseStat(content string) (processStat, bool) {
	fields := strings.Fields(content[strings.LastIndexByte(content, ')')+1:])
	if len(fields) < 5 {
		return processStat{}, false
	}
	pgid, groupErr := strconv.Atoi(fields[2])
	device, deviceErr := strconv.ParseInt(fields[4], 10, 64)
	encoded := uint32(device)
	return processStat{
		state:  fields[0],
		pgid:   pgid,
		device: unix.Mkdev(encoded>>8&0xfff, encoded&0xff|encoded>>12&0xfff00),
	}, groupErr == nil && deviceErr == nil
}
