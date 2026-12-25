package server

import (
	"sync"

	"github.com/shuymn/chaldea/internal/store"
)

const (
	clientEventBuffer = 1024
	clientFrameBuffer = 64
)

type Hub struct {
	mu          sync.Mutex
	eventBuffer int
	clients     map[*client]struct{}
	closed      chan struct{}
	closeOnce   sync.Once
}

func NewHub() *Hub {
	return &Hub{eventBuffer: clientEventBuffer, clients: map[*client]struct{}{}, closed: make(chan struct{})}
}

type client struct {
	mu       sync.Mutex
	limit    int
	events   []store.Event
	lagging  bool
	frames   []any
	overrun  bool
	incoming chan struct{}
}

type delivery struct {
	events  []store.Event
	lagging bool
	frames  []any
	overrun bool
}

func (h *Hub) join() *client {
	c := &client{limit: h.eventBuffer, lagging: true, incoming: make(chan struct{}, 1)}
	c.incoming <- struct{}{}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.clients[c] = struct{}{}
	return c
}

func (h *Hub) leave(c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.clients, c)
}

func (h *Hub) Close() { h.closeOnce.Do(func() { close(h.closed) }) }

func (h *Hub) PublishEvents(events []store.Event) {
	h.each(func(c *client) { c.offerEvents(events) })
}

func (h *Hub) PublishFrame(frame any) {
	h.each(func(c *client) { c.offerFrame(frame) })
}

func (h *Hub) each(offer func(*client)) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.clients {
		offer(c)
	}
}

func (c *client) offerEvents(events []store.Event) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.lagging {
		return
	}
	if len(c.events)+len(events) > c.limit {
		c.events, c.lagging = nil, true
	} else {
		c.events = append(c.events, events...)
	}
	c.wake()
}

func (c *client) offerFrame(frame any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.frames) >= clientFrameBuffer {
		c.overrun = true
	} else {
		c.frames = append(c.frames, frame)
	}
	c.wake()
}

func (c *client) wake() {
	select {
	case c.incoming <- struct{}{}:
	default:
	}
}

func (c *client) take() delivery {
	c.mu.Lock()
	defer c.mu.Unlock()
	taken := delivery{events: c.events, lagging: c.lagging, frames: c.frames, overrun: c.overrun}
	c.events, c.lagging, c.frames = nil, false, nil
	return taken
}
