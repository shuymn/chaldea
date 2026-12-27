package pty

import (
	"errors"
	"log/slog"
	"sync"
)

const (
	inputBytes      = 1 << 20
	inputChunkBytes = 4 << 10
)

var errInputFull = errors.New("terminal input queue is full")

type inputQueue struct {
	pty *PTY

	mu      sync.Mutex
	changed sync.Cond
	pending []byte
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

func (q *inputQueue) next() (chunk []byte, open bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for len(q.pending) == 0 && !q.closed {
		q.changed.Wait()
	}
	size := min(len(q.pending), inputChunkBytes)
	chunk, q.pending = q.pending[:size:size], q.pending[size:]
	return chunk, !q.closed
}

func (q *inputQueue) drain() {
	defer q.close()
	for {
		chunk, open := q.next()
		if !open {
			return
		}
		if _, err := q.pty.Write(chunk); err != nil {
			slog.Debug("terminal input was dropped", "error", err)
			return
		}
	}
}
