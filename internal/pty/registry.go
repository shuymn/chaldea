package pty

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"maps"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"
)

const drainTimeout = 250 * time.Millisecond

var (
	ErrNotFound = errors.New("terminal not found")

	errClosed = errors.New("terminals are closed")
)

type Info struct {
	ID        string `json:"id"`
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
	Size
	Running   bool   `json:"running"`
	ExitCode  *int   `json:"exitCode"`
	CreatedAt string `json:"createdAt"`
}

type Terminal struct {
	pty     *PTY
	input   *inputQueue
	drained chan struct{}
	settled sync.Once

	mu        sync.Mutex
	info      Info
	output    ring
	delivered int64
	changed   chan struct{}
	attached  []*Attachment
}

type Registry struct {
	onExit func(Info)
	tasks  sync.WaitGroup

	mu        sync.Mutex
	closed    bool
	terminals map[string]*Terminal
}

func NewRegistry(onExit func(Info)) *Registry {
	return &Registry{onExit: onExit, terminals: map[string]*Terminal{}}
}

func (r *Registry) Open(cmd *exec.Cmd, info Info) (Info, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return Info{}, errClosed
	}
	p, err := Start(cmd, info.Size)
	if err != nil {
		return Info{}, err
	}
	info.ID, info.Running, info.ExitCode = rand.Text(), true, nil
	t := &Terminal{pty: p, info: info, input: newInputQueue(p), drained: make(chan struct{}), changed: make(chan struct{})}
	r.terminals[info.ID] = t
	r.tasks.Go(t.collect)
	r.tasks.Go(t.input.drain)
	r.tasks.Go(func() {
		<-p.Exited()
		t.settle()
		if exited, retained := t.Info(), r.retains(info.ID); retained && r.onExit != nil {
			r.onExit(exited)
		}
	})
	return info, nil
}

func (r *Registry) retains(id string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.terminals[id] != nil
}

func (r *Registry) Get(id string) (*Terminal, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t, ok := r.terminals[id]
	if !ok {
		return nil, ErrNotFound
	}
	return t, nil
}

func (r *Registry) List() []Info {
	r.mu.Lock()
	defer r.mu.Unlock()
	infos := make([]Info, 0, len(r.terminals))
	for _, t := range r.terminals {
		infos = append(infos, t.Info())
	}
	slices.SortFunc(infos, func(a, b Info) int {
		if order := strings.Compare(a.CreatedAt, b.CreatedAt); order != 0 {
			return order
		}
		return strings.Compare(a.ID, b.ID)
	})
	return infos
}

func (r *Registry) Close(ids ...string) []Info {
	r.mu.Lock()
	var closing []*Terminal
	for _, id := range ids {
		if t, ok := r.terminals[id]; ok {
			closing = append(closing, t)
			delete(r.terminals, id)
		}
	}
	r.mu.Unlock()
	var settling sync.WaitGroup
	for _, t := range closing {
		settling.Go(t.settle)
	}
	settling.Wait()
	infos := make([]Info, len(closing))
	for i, t := range closing {
		infos[i] = t.Info()
	}
	return infos
}

func (r *Registry) Shutdown() {
	r.mu.Lock()
	r.closed = true
	ids := slices.Collect(maps.Keys(r.terminals))
	r.mu.Unlock()
	r.Close(ids...)
	r.tasks.Wait()
}

func (t *Terminal) Info() Info {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.info
}

func (t *Terminal) EnqueueInput(b []byte) error { return t.input.add(b) }

func (t *Terminal) Resize(size Size) error {
	if !size.valid() {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.info.Running {
		return nil
	}
	t.info.Size = size
	return t.pty.Resize(size)
}

func (t *Terminal) collect() {
	defer close(t.drained)
	buffer := make([]byte, chunkBytes)
	for {
		n, err := t.pty.Read(buffer)
		if n > 0 {
			t.change(func() { t.output.write(buffer[:n]) })
		}
		if err != nil {
			return
		}
	}
}

func (t *Terminal) change(apply func()) {
	t.mu.Lock()
	defer t.mu.Unlock()
	apply()
	close(t.changed)
	t.changed = make(chan struct{})
}

func (t *Terminal) settle() {
	t.settled.Do(func() {
		t.input.close()
		t.pty.Stop()
		select {
		case <-t.drained:
		case <-time.After(drainTimeout):
		}
		t.pty.Close()
		code := t.pty.ExitCode()
		t.change(func() { t.info.Running, t.info.ExitCode = false, &code })
	})
}

type Attachment struct {
	terminal *Terminal
	offset   int64
	replayed int64
}

func (t *Terminal) Attach() *Attachment {
	t.mu.Lock()
	defer t.mu.Unlock()
	a := &Attachment{terminal: t, replayed: t.delivered}
	t.attached = append(t.attached, a)
	return a
}

func (a *Attachment) Detach() {
	t := a.terminal
	t.mu.Lock()
	defer t.mu.Unlock()
	t.attached = slices.DeleteFunc(t.attached, func(other *Attachment) bool { return other == a })
}

func (a *Attachment) Reply(b []byte) error {
	t := a.terminal
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.attached) == 0 || t.attached[0] != a {
		return nil
	}
	return t.input.add(b)
}

func (a *Attachment) Replaying() bool { return a.offset < a.replayed }

func (a *Attachment) Next(ctx context.Context) ([]byte, error) {
	t := a.terminal
	for {
		t.mu.Lock()
		chunk, next := t.output.read(a.offset)
		if excess := next - a.replayed; a.Replaying() && 0 < excess && excess < int64(len(chunk)) {
			chunk, next = chunk[:len(chunk)-int(excess)], a.replayed
		}
		t.delivered = max(t.delivered, next)
		running, changed := t.info.Running, t.changed
		t.mu.Unlock()
		if len(chunk) > 0 {
			a.offset = next
			return chunk, nil
		}
		if !running {
			return nil, io.EOF
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}
