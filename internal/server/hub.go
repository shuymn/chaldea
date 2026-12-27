package server

import (
	"sync"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/store"
)

const clientEventBuffer = 1024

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
	queue    []any
	streamed int
	resyncs  int
	lagging  bool
	incoming chan struct{}
}

type delivery struct {
	queue   []any
	lagging bool
}

func (h *Hub) join(behind bool) *client {
	c := &client{limit: h.eventBuffer, lagging: behind, incoming: make(chan struct{}, 1)}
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

func (h *Hub) PublishLive(frame acp.LiveFrame) {
	h.each(func(c *client) { c.offerLive(frame) })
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
	c.stream(events, len(events))
}

func (c *client) offerLive(frame acp.LiveFrame) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.stream(frame, 1)
}

func (c *client) stream(item any, size int) {
	if c.lagging {
		return
	}
	if c.streamed+size > c.limit {
		c.queue, c.streamed, c.lagging = nil, 0, true
		c.resyncs++
	} else {
		c.queue = append(c.queue, item)
		c.streamed += size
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
	taken := delivery{queue: c.queue, lagging: c.lagging}
	c.queue, c.streamed, c.lagging = nil, 0, false
	return taken
}
