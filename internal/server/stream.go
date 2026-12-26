package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/coder/websocket"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/pty"
	"github.com/shuymn/chaldea/internal/store"
)

const (
	replayBatch       = 512
	writeTimeout      = 30 * time.Second
	heartbeatInterval = 20 * time.Second
	heartbeatTimeout  = 30 * time.Second
)

var errOverrun = errors.New("client fell too far behind")

type Stream struct {
	Hub        *Hub
	Store      *store.Store
	Manager    *acp.Manager
	Terminals  *Terminals
	ScratchDir func(context.Context) (string, error)

	DefaultScratchDir string

	heartbeat time.Duration
}

type bootstrapFrame struct {
	Type          string              `json:"type"`
	Targets       []acp.TargetInfo    `json:"targets"`
	TargetCatalog []acp.CatalogTarget `json:"targetCatalog"`
	Terminals     []pty.Info          `json:"terminals"`
	ScratchDir    string              `json:"scratchDir"`

	DefaultScratchDir string `json:"defaultScratchDir"`
	store.Snapshot
	InitialTranscript *acp.Transcript `json:"initialTranscript,omitempty"`
}

type eventsFrame struct {
	Type   string        `json:"type"`
	Events []store.Event `json:"events"`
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
	go beat(ctx, cancel, socket, s.heartbeat)

	c := s.Hub.join(since > 0)
	defer s.Hub.leave(c)
	switch err := s.pump(ctx, socket, c, since, r.URL.Query().Get("session")); {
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

func beat(ctx context.Context, disconnect context.CancelFunc, socket *websocket.Conn, interval time.Duration) {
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

func (s *Stream) pump(ctx context.Context, socket *websocket.Conn, c *client, since int64, sessionID string) error {
	snapshot, err := s.Store.Snapshot(ctx)
	if err != nil {
		return err
	}
	last := since
	if since == 0 || since > snapshot.Seq {
		last = snapshot.Seq
	}
	scratchDir, err := s.ScratchDir(ctx)
	if err != nil {
		return err
	}
	for i := range snapshot.Hosts {
		if err := s.Manager.NormalizeDefaults(&snapshot.Hosts[i]); err != nil {
			return err
		}
	}
	bootstrap := bootstrapFrame{
		Type:          "bootstrap",
		Snapshot:      snapshot,
		Targets:       s.Manager.Targets(),
		TargetCatalog: s.Manager.TargetCatalog(),
		Terminals:     s.Terminals.List(),
		ScratchDir:    scratchDir,

		DefaultScratchDir: s.DefaultScratchDir,
	}
	if slices.ContainsFunc(snapshot.Sessions, func(session store.Session) bool { return session.ID == sessionID }) {
		transcript, err := s.Manager.Transcript(ctx, sessionID, 0, 0)
		if err != nil {
			return err
		}
		bootstrap.InitialTranscript = &transcript
	}
	if err := send(ctx, socket, bootstrap); err != nil {
		return err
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
			s.Manager.DeliverLive(c.offerLive)
		}
		for _, item := range pending.queue {
			if events, ok := item.([]store.Event); ok {
				last, err = sendEvents(ctx, socket, events, last)
			} else {
				err = send(ctx, socket, item)
			}
			if err != nil {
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
	missed := slices.IndexFunc(events, func(event store.Event) bool { return event.Seq > last })
	if missed < 0 {
		return last, nil
	}
	if err := send(ctx, socket, eventsFrame{Type: "events", Events: events[missed:]}); err != nil {
		return last, err
	}
	return events[len(events)-1].Seq, nil
}

func send(ctx context.Context, socket *websocket.Conn, frame any) error {
	encoded, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return write(ctx, socket, websocket.MessageText, encoded)
}

func write(ctx context.Context, socket *websocket.Conn, kind websocket.MessageType, content []byte) error {
	ctx, cancel := context.WithTimeout(ctx, writeTimeout)
	defer cancel()
	return socket.Write(ctx, kind, content)
}
