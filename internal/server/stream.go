package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/coder/websocket"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	replayBatch       = 512
	writeTimeout      = 30 * time.Second
	heartbeatInterval = 20 * time.Second
	heartbeatTimeout  = 30 * time.Second
)

var errOverrun = errors.New("client fell too far behind")

type Host struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

var localHost = Host{ID: "", Name: "Local"}

type Stream struct {
	Hub        *Hub
	Store      *store.Store
	Targets    func() []acp.TargetInfo
	ScratchDir string

	heartbeat time.Duration
}

type bootstrapFrame struct {
	Type       string           `json:"type"`
	Targets    []acp.TargetInfo `json:"targets"`
	Hosts      []Host           `json:"hosts"`
	ScratchDir string           `json:"scratchDir"`
	store.Snapshot
}

type eventFrame struct {
	Type  string      `json:"type"`
	Event store.Event `json:"event"`
}

func (s *Stream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	since, err := parseSince(r.URL.Query().Get("since"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "since must be a non-negative integer")
		return
	}
	socket, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer socket.CloseNow()
	ctx, cancel := context.WithCancel(socket.CloseRead(r.Context()))
	defer cancel()
	go s.beat(ctx, cancel, socket)

	c := s.Hub.join()
	defer s.Hub.leave(c)
	switch err := s.pump(ctx, socket, c, since); {
	case err == nil:
		socket.Close(websocket.StatusGoingAway, "daemon stopped")
	case errors.Is(err, errOverrun):
		socket.Close(websocket.StatusTryAgainLater, err.Error())
	}
}

func parseSince(raw string) (int64, error) {
	if raw == "" {
		return 0, nil
	}
	since, err := strconv.ParseUint(raw, 10, 63)
	return int64(since), err
}

func (s *Stream) beat(ctx context.Context, disconnect context.CancelFunc, socket *websocket.Conn) {
	interval := s.heartbeat
	if interval == 0 {
		interval = heartbeatInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		ping, cancel := context.WithTimeout(ctx, heartbeatTimeout)
		err := socket.Ping(ping)
		cancel()
		if err != nil {
			disconnect()
			return
		}
	}
}

func (s *Stream) pump(ctx context.Context, socket *websocket.Conn, c *client, since int64) error {
	snapshot, err := s.Store.Snapshot(ctx)
	if err != nil {
		return err
	}
	if err := send(ctx, socket, bootstrapFrame{
		Type:       "bootstrap",
		Snapshot:   snapshot,
		Targets:    s.Targets(),
		Hosts:      []Host{localHost},
		ScratchDir: s.ScratchDir,
	}); err != nil {
		return err
	}
	last := since
	if last > snapshot.Seq {
		last = 0
	}

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.Hub.closed:
			return nil
		case <-c.incoming:
		}
		pending := c.take()
		if pending.lagging {
			if last, err = s.replay(ctx, socket, last); err != nil {
				return err
			}
		}
		if last, err = sendEvents(ctx, socket, pending.events, last); err != nil {
			return err
		}
		for _, frame := range pending.frames {
			if err := send(ctx, socket, frame); err != nil {
				return err
			}
		}
		if pending.overrun {
			return errOverrun
		}
	}
}

func (s *Stream) replay(ctx context.Context, socket *websocket.Conn, last int64) (int64, error) {
	for {
		events, err := s.Store.EventsAfter(ctx, last, replayBatch)
		if err != nil {
			return last, err
		}
		if last, err = sendEvents(ctx, socket, events, last); err != nil || len(events) < replayBatch {
			return last, err
		}
	}
}

func sendEvents(ctx context.Context, socket *websocket.Conn, events []store.Event, last int64) (int64, error) {
	for _, event := range events {
		if event.Seq <= last {
			continue
		}
		if err := send(ctx, socket, eventFrame{Type: "event", Event: event}); err != nil {
			return last, err
		}
		last = event.Seq
	}
	return last, nil
}

func send(ctx context.Context, socket *websocket.Conn, frame any) error {
	encoded, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, writeTimeout)
	defer cancel()
	return socket.Write(ctx, websocket.MessageText, encoded)
}
