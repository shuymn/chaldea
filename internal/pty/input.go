package pty

import (
	"bytes"
	"errors"
	"log/slog"
	"os"
	"sync"
	"time"
)

const (
	inputBytes      = 1 << 20
	inputChunkBytes = 4 << 10
	interruptGrace  = 50 * time.Millisecond

	interrupt = 0x03
)

var errInputFull = errors.New("terminal input queue is full")

type inputQueue struct {
	pty *PTY

	mu      sync.Mutex
	changed sync.Cond
	pending []byte
	writing bool
	closed  bool
}

func newInputQueue(p *PTY) *inputQueue {
	q := &inputQueue{pty: p}
	q.changed.L = &q.mu
	return q
}

func (q *inputQueue) add(b []byte) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return errClosed
	}
	if at := bytes.IndexByte(b, interrupt); at >= 0 && (q.writing || len(q.pending) > 0) {
		q.pending, b = nil, b[at:]
		if q.writing {
			if err := q.pty.master.SetWriteDeadline(time.Now().Add(interruptGrace)); err != nil {
				return err
			}
		}
	}
	if len(q.pending)+len(b) > inputBytes {
		return errInputFull
	}
	q.pending = append(q.pending, b...)
	q.changed.Signal()
	return nil
}

func (q *inputQueue) close() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.closed, q.pending = true, nil
	q.changed.Signal()
}

func (q *inputQueue) next() (chunk []byte, err error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.writing = false
	for len(q.pending) == 0 && !q.closed {
		q.changed.Wait()
	}
	if q.closed {
		return nil, errClosed
	}
	size := min(len(q.pending), inputChunkBytes)
	if at := bytes.IndexByte(q.pending[1:size], interrupt); at >= 0 {
		size = at + 1
	}
	chunk, q.pending = q.pending[:size:size], q.pending[size:]
	q.writing = true
	return chunk, q.pty.master.SetWriteDeadline(time.Time{})
}

func (q *inputQueue) drain() {
	defer q.close()
	for {
		chunk, err := q.next()
		if err != nil {
			return
		}
		if chunk[0] == interrupt {
			if err := q.pty.discardInput(); err != nil {
				slog.Debug("terminal input could not be discarded", "error", err)
			}
		}
		if _, err := q.pty.Write(chunk); err != nil && !errors.Is(err, os.ErrDeadlineExceeded) {
			slog.Debug("terminal input was dropped", "error", err)
			return
		}
	}
}
