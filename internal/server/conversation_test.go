package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/attachments"
	"github.com/shuymn/chaldea/internal/auth"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/mcp"
	"github.com/shuymn/chaldea/internal/pty"
	"github.com/shuymn/chaldea/internal/store"
)

const waitTimeout = 30 * time.Second

func TestMain(m *testing.M) { acptest.Main(m) }

type daemon struct {
	t       *testing.T
	url     string
	journal string
	store   *store.Store
	hub     *Hub
	stop    func()

	dispatcher *Dispatcher
	next       int
}

type daemonOptions struct {
	dataDir     string
	load        acptest.Load
	eventBuffer int
	ssh         string
	targets     map[string]config.Target
	publicURL   string
}

func startDaemon(t *testing.T, options daemonOptions) *daemon {
	t.Helper()
	if options.dataDir == "" {
		options.dataDir = t.TempDir()
	}
	d := &daemon{t: t, journal: filepath.Join(options.dataDir, "journal"), hub: NewHub()}
	if options.eventBuffer > 0 {
		d.hub.eventBuffer = options.eventBuffer
	}
	st, err := store.Open(t.Context(), options.dataDir, d.hub.PublishEvents)
	if err != nil {
		t.Fatal(err)
	}
	d.store = st
	if options.targets == nil {
		options.targets = map[string]config.Target{"example": acptest.Target(t, d.journal, options.load)}
	}
	runner := hostrunner.New(hostrunner.Options{DataDir: options.dataDir, SSHBinary: options.ssh, Commands: PreferredCommands(st), Hosts: st.Host})
	gateway, err := mcp.Listen()
	if err != nil {
		t.Fatal(err)
	}
	library := attachments.New(filepath.Join(options.dataDir, "attachments"), st)
	manager, err := acp.NewManager(t.Context(), acp.Options{
		Tools:       gateway,
		Store:       st,
		Attachments: library,
		Targets:     options.targets,
		MCPServers:  []json.RawMessage{json.RawMessage(`{"name":"docs","command":"docs-server","args":[],"env":[]}`)},
		Runner:      runner,

		PublishLive: d.hub.PublishLive,
	})
	if err != nil {
		t.Fatal(err)
	}
	terminals := NewTerminals(st)
	device, err := auth.NewPairing(t.Context(), st)
	if err != nil {
		t.Fatal(err)
	}
	d.dispatcher = NewDispatcher(DispatcherOptions{
		Store: st, Manager: manager, Runner: runner, Terminals: terminals,
		Pairing: Pairing{Device: device, HostName: "workstation", PublicURL: options.publicURL},
	})
	served := make(chan error, 1)
	go func() {
		served <- gateway.Serve(mcp.Backend{Store: st, Manager: manager, RegisterArtifact: d.dispatcher.RegisterArtifact})
	}()
	httpServer := httptest.NewServer(New(Options{
		Assets:      fstest.MapFS{},
		Widgets:     FileWidgets{Root: os.DirFS(filepath.Join(options.dataDir, "widgets"))},
		Commands:    d.dispatcher,
		Queries:     d.dispatcher,
		Files:       d.dispatcher,
		Attachments: library,
		PTY:         TerminalStream{Terminals: terminals},
		Events:      &Stream{Hub: d.hub, Store: st, Manager: manager, Terminals: terminals, ScratchDir: runner.ScratchDir, DefaultScratchDir: runner.DefaultScratchDir(), heartbeat: 20 * time.Millisecond},
	}))
	d.url = httpServer.URL
	stopped := false
	d.stop = func() {
		if stopped {
			return
		}
		stopped = true
		d.hub.Close()
		d.dispatcher.Close()
		terminals.Shutdown()
		httpServer.Close()
		manager.Close()
		if err := errors.Join(gateway.Close(), <-served); err != nil {
			t.Error(err)
		}
		if err := st.Close(); err != nil {
			t.Error(err)
		}
	}
	t.Cleanup(d.stop)
	return d
}

func (d *daemon) post(requestID, kind string, payload any) (int, string) {
	d.t.Helper()
	body, err := json.Marshal(map[string]any{"requestId": requestID, "type": kind, "payload": payload})
	if err != nil {
		d.t.Fatal(err)
	}
	response, err := http.Post(d.url+"/api/commands", "application/json", strings.NewReader(string(body)))
	if err != nil {
		d.t.Fatal(err)
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil {
		d.t.Fatal(err)
	}
	return response.StatusCode, string(content)
}

func (d *daemon) command(kind string, payload any) string {
	d.t.Helper()
	d.next++
	requestID := fmt.Sprintf("%s-%d", kind, d.next)
	if status, body := d.post(requestID, kind, payload); status != http.StatusAccepted {
		d.t.Fatalf("%s = %d %s", kind, status, body)
	}
	return requestID
}

type frame struct {
	Type string `json:"type"`

	Seq     int64            `json:"seq"`
	Targets []acp.TargetInfo `json:"targets"`

	TargetCatalog []acp.CatalogTarget `json:"targetCatalog"`

	Hosts       []store.Host                 `json:"hosts"`
	Terminals   []pty.Info                   `json:"terminals"`
	Queues      map[string][]store.QueueItem `json:"queues"`
	ScratchDir  string                       `json:"scratchDir"`
	Sessions    []store.Session              `json:"sessions"`
	Drafts      map[string]json.RawMessage   `json:"drafts"`
	Preferences map[string]json.RawMessage   `json:"preferences"`

	InitialTranscript *acp.Transcript `json:"initialTranscript"`
	Events            []store.Event   `json:"events"`
	acp.LiveFrame
}

type stream struct {
	t         *testing.T
	socket    *websocket.Conn
	bootstrap frame
	last      int64
	events    []store.Event
	unread    []store.Event
	live      []acp.LiveFrame
}

func (d *daemon) connect(since int64) *stream { return d.open(since, "") }

func (d *daemon) open(since int64, sessionID string) *stream {
	d.t.Helper()
	socket, _, err := websocket.Dial(d.t.Context(), fmt.Sprintf("%s/ws?since=%d&session=%s", d.url, since, sessionID), nil)
	if err != nil {
		d.t.Fatal(err)
	}
	socket.SetReadLimit(-1)
	d.t.Cleanup(func() { socket.CloseNow() })
	s := &stream{t: d.t, socket: socket, last: since}
	s.bootstrap = s.read()
	if s.bootstrap.Type != "bootstrap" {
		d.t.Fatalf("first frame = %+v", s.bootstrap)
	}
	if since == 0 || since > s.bootstrap.Seq {
		s.last = s.bootstrap.Seq
	}
	return s
}

func (s *stream) read() frame {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(s.t.Context(), waitTimeout)
	defer cancel()
	_, content, err := s.socket.Read(ctx)
	if err != nil {
		s.t.Fatalf("read after seq %d: %v; saw %v", s.last, err, kinds(s.events))
	}
	var f frame
	if err := json.Unmarshal(content, &f); err != nil {
		s.t.Fatal(err)
	}
	switch f.Type {
	case "events":
		for _, event := range f.Events {
			if event.Seq != s.last+1 {
				s.t.Fatalf("seq %d follows %d", event.Seq, s.last)
			}
			s.last = event.Seq
		}
		s.events = append(s.events, f.Events...)
		s.unread = append(s.unread, f.Events...)
	case "live":
		s.live = append(s.live, f.LiveFrame)
	}
	return f
}

func (s *stream) untilLive(kind store.Kind) acp.LiveFrame {
	s.t.Helper()
	for {
		if f := s.read(); f.Type == "live" && f.LiveFrame.Kind == kind {
			return f.LiveFrame
		}
	}
}

func (s *stream) until(kind store.Kind) store.Event {
	s.t.Helper()
	return s.untilMatch(func(event store.Event) bool { return event.Kind == kind })
}

func (s *stream) untilMatch(match func(store.Event) bool) store.Event {
	s.t.Helper()
	for {
		for len(s.unread) > 0 {
			event := s.unread[0]
			s.unread = s.unread[1:]
			if match(event) {
				return event
			}
		}
		s.read()
	}
}

func (s *stream) created() store.Session {
	s.t.Helper()
	return sessionOf(s.t, s.until(store.SessionCreated))
}

func (s *stream) ready() store.Session {
	s.t.Helper()
	for {
		if session := sessionOf(s.t, s.until(store.SessionUpdated)); session.ACPSessionID != "" {
			return session
		}
	}
}

func sessionOf(t *testing.T, event store.Event) store.Session {
	t.Helper()
	return field[struct {
		Session store.Session `json:"session"`
	}](t, event).Session
}

func field[T any](t *testing.T, event store.Event) T {
	t.Helper()
	var payload T
	if err := json.Unmarshal(event.Payload, &payload); err != nil {
		t.Fatal(err)
	}
	return payload
}

func kinds(events []store.Event) []store.Kind {
	kinds := make([]store.Kind, len(events))
	for i, event := range events {
		kinds[i] = event.Kind
	}
	return kinds
}

func (d *daemon) session(id string) (store.Session, acp.SessionConfig) {
	d.t.Helper()
	session, err := d.store.Session(d.t.Context(), id)
	if err != nil {
		d.t.Fatal(err)
	}
	var cfg acp.SessionConfig
	if err := json.Unmarshal(session.Config, &cfg); err != nil {
		d.t.Fatal(err)
	}
	return session, cfg
}

func (d *daemon) methods() []string {
	d.t.Helper()
	var methods []string
	for _, m := range acptest.Journal(d.t, d.journal) {
		if m.Method != "" {
			methods = append(methods, m.Method)
		}
	}
	return methods
}

func currentValues(t *testing.T, cfg acp.SessionConfig) map[string]any {
	t.Helper()
	values := map[string]any{}
	for _, raw := range cfg.ConfigOptions {
		var option struct {
			ID           string `json:"id"`
			CurrentValue any    `json:"currentValue"`
		}
		if err := json.Unmarshal(raw, &option); err != nil {
			t.Fatal(err)
		}
		values[option.ID] = option.CurrentValue
	}
	return values
}

func prompt(sessionID, text string) map[string]string {
	return map[string]string{"sessionId": sessionID, "text": text}
}

func TestConversationStreamsAndResumes(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	live := d.connect(0)
	if b := live.bootstrap; b.Seq != 0 || len(b.Targets) != 1 || b.Targets[0].ID != "example" || len(b.Hosts) != 1 || !filepath.IsAbs(b.ScratchDir) || b.Sessions == nil || b.Drafts == nil || b.Preferences == nil {
		t.Errorf("bootstrap = %+v", b)
	}

	create := map[string]any{
		"target":                "example",
		"additionalDirectories": []string{"/workspace/shared"},
		"configOptions":         map[string]any{"effort": "high", "model": "large", "search": true},
		"modeId":                "code",
	}
	for range 2 {
		if status, body := d.post("create-1", "session.create", create); status != http.StatusAccepted {
			t.Fatalf("create = %d %s", status, body)
		}
	}
	session := live.created()
	if session.Cwd != live.bootstrap.ScratchDir || session.Kind != store.KindMain || session.Status != store.StatusIdle {
		t.Errorf("session = %+v", session)
	}
	d.command("session.prompt", prompt(session.ID, "tour"))
	completed := live.until(store.TurnCompleted)

	want := []store.Kind{
		store.AgentThought, store.AgentMessage,
		store.ToolCall, store.ToolUpdate, store.ToolCall, store.ToolCall, store.ToolUpdate,
		store.UsageUpdated, store.SessionUpdated, store.ConfigUpdated, store.ConfigUpdated, store.TurnCompleted,
	}
	if got := kinds(live.events[len(live.events)-len(want):]); !slices.Equal(got, want) {
		t.Errorf("turn = %v, want %v", got, want)
	}
	summary := field[struct {
		StopReason    string         `json:"stopReason"`
		DurationMs    *int64         `json:"durationMs"`
		Tools         map[string]int `json:"tools"`
		LastToolTitle string         `json:"lastToolTitle"`
	}](t, completed)
	if summary.StopReason != "end_turn" || summary.DurationMs == nil || summary.LastToolTitle != "go test ./..." ||
		summary.Tools["read"] != 1 || summary.Tools["edit"] != 1 || summary.Tools["execute"] != 1 || summary.Tools["other"] != 0 {
		t.Errorf("summary = %s", completed.Payload)
	}

	stored, cfg := d.session(session.ID)
	if stored.Status != store.StatusIdle || !stored.Unread || stored.Title != "Suggested title" || stored.TitleLocked {
		t.Errorf("stored = %+v", stored)
	}
	if values := currentValues(t, cfg); values["model"] != "large" || values["effort"] != "high" || values["search"] != true {
		t.Errorf("values = %v", values)
	}
	if cfg.Modes.CurrentModeID != "code" || cfg.Usage == nil || *cfg.Usage != (acp.Usage{Used: 1200, Size: 200000}) {
		t.Errorf("config = %+v", cfg)
	}
	if got, want := d.methods(), []string{
		"initialize", "session/new", "session/set_config_option", "session/set_config_option",
		"session/set_config_option", "session/set_mode", "session/prompt",
	}; !slices.Equal(got, want) {
		t.Errorf("methods = %v, want %v", got, want)
	}
	opened := acptest.Journal(t, d.journal)[1]
	var params struct {
		Cwd                   string            `json:"cwd"`
		AdditionalDirectories []string          `json:"additionalDirectories"`
		MCPServers            []json.RawMessage `json:"mcpServers"`
	}
	if err := json.Unmarshal(opened.Params, &params); err != nil || params.Cwd != session.Cwd || len(params.AdditionalDirectories) != 1 || len(params.MCPServers) != 2 {
		t.Errorf("session/new = %s, %v", opened.Params, err)
	}

	middle := live.events[len(live.events)/2].Seq
	live.socket.CloseNow()
	d.command("session.prompt", prompt(session.ID, "again"))
	resumed := d.connect(middle)
	if resumed.bootstrap.Seq < completed.Seq || len(resumed.bootstrap.Sessions) != 1 || len(resumed.bootstrap.Targets[0].ConfigOptions) != 3 {
		t.Errorf("bootstrap = %+v", resumed.bootstrap)
	}
	if target := resumed.bootstrap.Targets[0]; target.Modes.CurrentModeID != "ask" {
		t.Errorf("new session defaults follow another session: %+v", target)
	} else if values := currentValues(t, acp.SessionConfig{ConfigOptions: target.ConfigOptions}); values["model"] != "small" || values["effort"] != "medium" || values["search"] != false {
		t.Errorf("new session defaults follow another session: %v", values)
	}
	resumed.until(store.TurnCompleted)
	resumed.until(store.TurnCompleted)

	for _, query := range []string{"ストリーミング描画", "描画", "echo: again"} {
		found := d.query("search.query", map[string]string{"query": query})
		if string(found.Data) != fmt.Sprintf(`{"sessionIds":[%q]}`, session.ID) {
			t.Errorf("search %q = %+v", query, found)
		}
	}
	ahead := d.connect(resumed.last + 1000)
	d.command("session.rename", map[string]string{"sessionId": session.ID, "title": "Renamed"})
	if event := ahead.until(store.SessionUpdated); event.Seq != resumed.last+1 {
		t.Errorf("future cursor resumed at %d", event.Seq)
	}
}

func TestPermissionResponse(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	session := s.created()
	d.command("session.prompt", prompt(session.ID, "permission"))
	requested := field[struct {
		PermissionID string           `json:"permissionId"`
		ToolCall     map[string]any   `json:"toolCall"`
		Options      []map[string]any `json:"options"`
	}](t, s.until(store.PermissionRequested))
	if len(requested.Options) != 2 || requested.ToolCall["title"] != "go test ./..." {
		t.Errorf("requested = %+v", requested)
	}
	if stored, _ := d.session(session.ID); stored.Status != store.StatusApproval {
		t.Errorf("status = %s", stored.Status)
	}
	if status, _ := d.post("busy", "session.prompt", prompt(session.ID, "too soon")); status != http.StatusConflict {
		t.Errorf("concurrent prompt = %d", status)
	}

	answer := map[string]string{"sessionId": session.ID, "permissionId": requested.PermissionID, "optionId": "missing"}
	if status, _ := d.post("answer-0", "permission.respond", answer); status != http.StatusBadRequest {
		t.Errorf("unknown option = %d", status)
	}
	answer["optionId"] = "allow"
	for range 2 {
		if status, body := d.post("answer-1", "permission.respond", answer); status != http.StatusAccepted {
			t.Errorf("answer = %d %s", status, body)
		}
	}
	if status, _ := d.post("answer-2", "permission.respond", answer); status != http.StatusBadRequest {
		t.Errorf("answered twice = %d", status)
	}
	if resolved := s.until(store.PermissionResolved); !strings.Contains(string(resolved.Payload), `"status":"working"`) {
		t.Errorf("resolved = %s", resolved.Payload)
	}
	chunk := s.until(store.AgentMessage)
	if !strings.Contains(string(chunk.Payload), `{\"outcome\":{\"outcome\":\"selected\",\"optionId\":\"allow\"}}`) {
		t.Errorf("agent received %s", chunk.Payload)
	}
	s.until(store.TurnCompleted)
}

func TestCancel(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	id := s.created().ID

	for _, tt := range []struct {
		prompt string
		wait   store.Kind
	}{
		{"immediately", store.UserMessage},
		{"wait", ""},
		{"permission", store.PermissionRequested},
	} {
		d.command("session.prompt", prompt(id, tt.prompt))
		if tt.wait == "" {
			s.untilLive(store.AgentMessageChunk)
		} else {
			s.until(tt.wait)
		}
		d.command("session.cancel", map[string]string{"sessionId": id})
		if tt.wait == store.PermissionRequested {
			if resolved := s.until(store.PermissionResolved); !strings.Contains(string(resolved.Payload), `"outcome":"cancelled"`) {
				t.Errorf("resolved = %s", resolved.Payload)
			}
			if chunk := s.until(store.AgentMessage); !strings.Contains(string(chunk.Payload), "cancelled") {
				t.Errorf("agent received %s", chunk.Payload)
			}
		}
		completed := s.until(store.TurnCompleted)
		if tt.prompt == "wait" && !strings.Contains(string(completed.Payload), `"stopReason":"cancelled"`) {
			t.Errorf("completed = %s", completed.Payload)
		}
	}
	d.command("session.cancel", map[string]string{"sessionId": id})
	if stored, _ := d.session(id); stored.Status != store.StatusIdle {
		t.Errorf("status = %s", stored.Status)
	}
}

func TestSlowClientResynchronizesFromStore(t *testing.T) {
	const flood = 2000
	d := startDaemon(t, daemonOptions{eventBuffer: 16})
	slow := d.connect(0)
	fast := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	id := fast.created().ID
	d.command("session.prompt", prompt(id, fmt.Sprintf("flood %d", flood)))
	completed := fast.until(store.TurnCompleted)

	d.hub.mu.Lock()
	resynced := 0
	for c := range d.hub.clients {
		c.mu.Lock()
		if c.resyncs > 0 {
			resynced++
		}
		c.mu.Unlock()
	}
	d.hub.mu.Unlock()
	if resynced == 0 {
		t.Error("no client fell behind its buffer")
	}

	if event := slow.until(store.TurnCompleted); event.Seq != completed.Seq || len(slow.events) != len(fast.events) {
		t.Errorf("slow client saw %d events up to %d, want %d up to %d", len(slow.events), event.Seq, len(fast.events), completed.Seq)
	}
	d.command("session.rename", map[string]string{"sessionId": id, "title": "Live again"})
	slow.untilMatch(func(event store.Event) bool {
		return event.Kind == store.SessionUpdated && sessionOf(t, event).Title == "Live again"
	})
}

func TestStreamRejectsInvalidCursor(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	for _, since := range []string{"-1", "x", "1.5"} {
		response, err := http.Get(d.url + "/ws?since=" + since)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusBadRequest {
			t.Errorf("since=%s: %d", since, response.StatusCode)
		}
	}
}

func TestRestart(t *testing.T) {
	for _, tt := range []struct {
		load     acptest.Load
		restored bool
	}{
		{acptest.LoadSucceeds, true},
		{acptest.LoadFails, false},
		{acptest.LoadCrashes, false},
		{acptest.LoadUnsupported, false},
	} {
		t.Run("load "+string(tt.load), func(t *testing.T) {
			dataDir := t.TempDir()
			first := startDaemon(t, daemonOptions{dataDir: dataDir, load: tt.load})
			s := first.connect(0)
			first.command("session.create", map[string]any{"target": "example", "configOptions": map[string]string{"model": "large"}})
			opened := s.ready()
			first.command("session.prompt", prompt(opened.ID, "wait"))
			s.untilLive(store.AgentMessageChunk)
			first.stop()

			second := startDaemon(t, daemonOptions{dataDir: dataDir, load: tt.load})
			resumed := second.connect(s.last)
			if len(resumed.bootstrap.Targets[0].ConfigOptions) != 3 {
				t.Errorf("bootstrap = %+v", resumed.bootstrap)
			}
			resumed.until(store.TurnResumed)
			resumed.until(store.TurnCompleted)
			if failed := second.history(opened.ID, store.TurnFailed); len(failed) != 0 {
				t.Errorf("failed = %+v", failed)
			}
			second.command("session.prompt", prompt(opened.ID, "hello"))
			resumed.until(store.TurnCompleted)
			stored, cfg := second.session(opened.ID)
			if (stored.ACPSessionID == opened.ACPSessionID) != tt.restored {
				t.Errorf("agent session %q, was %q", stored.ACPSessionID, opened.ACPSessionID)
			}
			if values := currentValues(t, cfg); values["model"] != "large" {
				t.Errorf("model was not reapplied: %v", values)
			}
			for _, event := range resumed.events {
				if strings.Contains(string(event.Payload), "replayed history") {
					t.Error("history replay was recorded twice")
				}
			}
		})
	}
}

func TestUncleanExitIsRecovered(t *testing.T) {
	dataDir := t.TempDir()
	st, err := store.Open(t.Context(), dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.Update(t.Context(), func(tx *store.Tx) error {
		if _, err := tx.CreateSession(store.Session{
			ID: "session-1", Kind: store.KindMain, Target: "example", Cwd: "/workspace/demo-app",
			Status: store.StatusApproval, Lifecycle: store.LifecycleActive, Config: json.RawMessage(`{}`),
		}); err != nil {
			return err
		}
		for _, event := range []store.NewEvent{
			{Kind: store.TurnStarted},
			{Kind: store.PermissionRequested, Payload: map[string]string{"permissionId": "answered"}},
			{Kind: store.PermissionResolved, Payload: map[string]string{"permissionId": "answered"}},
			{Kind: store.PermissionRequested, Payload: map[string]string{"permissionId": "open"}},
		} {
			event.SessionID, event.TurnID = "session-1", "turn-1"
			if err := tx.Append(event); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	s := startDaemon(t, daemonOptions{dataDir: dataDir}).connect(1)
	if s.bootstrap.Sessions[0].Status != store.StatusFailed || s.until(store.TurnFailed).TurnID != "turn-1" {
		t.Errorf("bootstrap = %+v", s.bootstrap.Sessions)
	}
	recovered := s.events[3:]
	if got, want := kinds(recovered), []store.Kind{store.PermissionResolved, store.TurnFailed}; !slices.Equal(got, want) {
		t.Fatalf("recovered = %v, want %v", got, want)
	}
	if resolved := recovered[0]; resolved.TurnID != "turn-1" || string(resolved.Payload) != `{"outcome":{"outcome":"cancelled"},"permissionId":"open","status":"idle"}` {
		t.Errorf("resolved = %+v", resolved)
	}
}

func TestAgentFailures(t *testing.T) {
	journal := filepath.Join(t.TempDir(), "journal")
	d := startDaemon(t, daemonOptions{targets: map[string]config.Target{
		"example": acptest.Target(t, journal, acptest.LoadUnsupported),
		"missing": {Command: "/workspace/missing-agent"},
		"silent":  {Command: "true"},
	}})
	s := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	id := s.created().ID
	s.ready()
	d.command("session.prompt", prompt(id, "crash"))
	if failed := s.until(store.TurnFailed); !strings.Contains(string(failed.Payload), "simulated crash") {
		t.Errorf("failed = %s", failed.Payload)
	}
	if stored, _ := d.session(id); stored.Status != store.StatusFailed {
		t.Errorf("status = %s", stored.Status)
	}
	d.command("session.prompt", prompt(id, "recovered"))
	s.until(store.TurnCompleted)

	for _, target := range []string{"missing", "silent"} {
		d.command("session.create", map[string]string{"target": target})
		created := s.created()
		if updated := sessionOf(t, s.until(store.SessionUpdated)); updated.ID != created.ID || updated.Status != store.StatusFailed {
			t.Errorf("%s = %+v", target, updated)
		}
	}
}

func TestRejectedSelectionsDoNotBlockPrompts(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("session.create", map[string]any{
		"target":        "example",
		"configOptions": map[string]string{"model": "unavailable", "effort": "high"},
	})
	id := s.created().ID
	d.command("session.prompt", prompt(id, "hello"))
	rejected := s.untilMatch(func(event store.Event) bool {
		return event.Kind == store.ConfigUpdated && strings.Contains(string(event.Payload), `"error"`)
	})
	if !strings.Contains(string(rejected.Payload), "value is unavailable") {
		t.Errorf("rejected = %s", rejected.Payload)
	}
	s.until(store.TurnCompleted)
	d.command("session.prompt", prompt(id, "again"))
	s.until(store.TurnCompleted)

	stored, cfg := d.session(id)
	if _, selected := cfg.Selections["model"]; selected || stored.Status != store.StatusIdle {
		t.Errorf("stored = %+v, selections = %v", stored, cfg.Selections)
	}
	if values := currentValues(t, cfg); values["model"] != "small" || values["effort"] != "high" {
		t.Errorf("values = %v", values)
	}
	if slices.Contains(kinds(s.events), store.TurnFailed) {
		t.Errorf("events = %v", kinds(s.events))
	}
}

func TestDeviceTokenIsNotInherited(t *testing.T) {
	t.Setenv(config.DeviceTokenVariable, "generic-device-token")
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	d.command("session.prompt", prompt(s.created().ID, "device token"))
	if chunk := s.until(store.AgentMessage); !strings.Contains(string(chunk.Payload), "device token inherited: false") {
		t.Errorf("agent reported %s", chunk.Payload)
	}
}

func TestMalformedChunksAreDropped(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	d.command("session.prompt", prompt(s.created().ID, "malformed chunks"))
	s.until(store.TurnCompleted)
	for _, event := range s.events {
		if event.Kind == store.AgentMessage || event.Kind == store.AgentThought {
			t.Errorf("recorded %s %s", event.Kind, event.Payload)
		}
	}
}

func TestFirstPromptNamesTheSession(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	id := s.created().ID
	for _, text := range []string{"\n  Fix the parser \r\nwith details", "second prompt"} {
		d.command("session.prompt", prompt(id, text))
		s.until(store.TurnCompleted)
		if stored, _ := d.session(id); stored.Title != "Fix the parser" || stored.TitleLocked {
			t.Errorf("after %q: title %q, locked %t", text, stored.Title, stored.TitleLocked)
		}
	}
	d.command("session.prompt", prompt(id, "tour"))
	s.until(store.TurnCompleted)
	if stored, _ := d.session(id); stored.Title != "Suggested title" {
		t.Errorf("title = %q", stored.Title)
	}
}

func TestAdditionalDirectoriesNeedAgentSupport(t *testing.T) {
	journal := filepath.Join(t.TempDir(), "journal")
	target := acptest.Target(t, journal, acptest.LoadUnsupported)
	target.Env[acptest.MinimalEnv] = "1"
	d := startDaemon(t, daemonOptions{targets: map[string]config.Target{"example": target}})
	s := d.connect(0)
	d.command("session.create", map[string]any{"target": "example", "additionalDirectories": []string{"/workspace/shared"}})
	s.created()
	updated := s.until(store.SessionUpdated)
	if sessionOf(t, updated).Status != store.StatusFailed || !strings.Contains(string(updated.Payload), "agent does not support additional directories") {
		t.Errorf("updated = %s", updated.Payload)
	}
	if methods := acptest.Journal(t, journal); len(methods) != 1 {
		t.Errorf("agent received %+v", methods)
	}
}

func TestLiveSettings(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	id := s.ready().ID
	configured := func(match func(acp.SessionConfig, string) bool) {
		t.Helper()
		s.untilMatch(func(event store.Event) bool {
			if event.Kind != store.ConfigUpdated {
				return false
			}
			payload := field[struct {
				acp.SessionConfig
				Error string `json:"error"`
			}](t, event)
			return match(payload.SessionConfig, payload.Error)
		})
	}

	d.command("session.config.set", map[string]any{"sessionId": id, "configId": "effort", "value": "high"})
	configured(func(cfg acp.SessionConfig, _ string) bool { return currentValues(t, cfg)["effort"] == "high" })
	d.command("session.config.set", map[string]any{"sessionId": id, "modeId": "code"})
	configured(func(cfg acp.SessionConfig, _ string) bool { return cfg.Modes.CurrentModeID == "code" })
	d.command("session.config.set", map[string]any{"sessionId": id, "configId": "model", "value": "unavailable"})
	configured(func(cfg acp.SessionConfig, failure string) bool {
		_, selected := cfg.Selections["model"]
		return strings.Contains(failure, "value is unavailable") && !selected && currentValues(t, cfg)["model"] == "small"
	})

	d.command("session.rename", map[string]string{"sessionId": id, "title": "Operator title"})
	d.command("session.prompt", prompt(id, "tour"))
	s.until(store.TurnCompleted)
	if stored, _ := d.session(id); stored.Title != "Operator title" || !stored.Unread {
		t.Errorf("stored = %+v", stored)
	}
	d.command("session.read", map[string]string{"sessionId": id})
	d.command("session.lifecycle.set", map[string]string{"sessionId": id, "lifecycle": "archived"})
	if stored, _ := d.session(id); stored.Unread || stored.Lifecycle != store.LifecycleArchived {
		t.Errorf("stored = %+v", stored)
	}
	d.command("session.prompt", prompt(id, "after archive"))
	s.until(store.TurnCompleted)
}

func TestInvalidCommands(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("session.create", map[string]string{"target": "example"})
	id := s.ready().ID
	for _, tt := range []struct {
		kind    string
		payload any
		status  int
	}{
		{"unknown", map[string]string{}, 400},
		{"session.create", nil, 400},
		{"session.create", map[string]string{"target": "unknown"}, 400},
		{"session.create", map[string]string{"target": "example", "host": "devbox"}, 400},
		{"session.create", map[string]string{"target": "example", "repository": "demo-app"}, 400},
		{"session.create", map[string]string{"target": "example", "kind": "side"}, 404},
		{"session.create", map[string]any{"target": "example", "additionalDirectories": []string{"shared"}}, 400},
		{"session.prompt", prompt("unknown", "hello"), 404},
		{"session.prompt", prompt(id, " "), 400},
		{"session.cancel", []string{}, 400},
		{"session.config.set", map[string]any{"sessionId": id}, 400},
		{"session.config.set", map[string]any{"sessionId": id, "configId": "missing", "value": "x"}, 400},
		{"session.config.set", map[string]any{"sessionId": id, "configId": "model", "value": 1}, 400},
		{"session.config.set", map[string]any{"sessionId": id, "modeId": "missing"}, 400},
		{"session.lifecycle.set", map[string]string{"sessionId": id, "lifecycle": "deleted"}, 400},
		{"session.rename", map[string]string{"sessionId": id}, 400},
		{"draft.save", map[string]string{"payload": "x"}, 400},
		{"preferences.save", map[string]string{"key": "x"}, 400},
		{"preferences.save", map[string]any{"key": "worktreeCommand", "value": []string{"git", "worktree"}}, 400},
		{"discovery.repos", map[string]string{"host": "devbox"}, 400},
	} {
		if status, body := d.post("invalid", tt.kind, tt.payload); status != tt.status {
			t.Errorf("%s %v = %d %s, want %d", tt.kind, tt.payload, status, body, tt.status)
		}
	}
	if snapshot, err := d.store.Snapshot(t.Context()); err != nil || snapshot.Seq != s.last {
		t.Errorf("rejected commands advanced seq to %d from %d, %v", snapshot.Seq, s.last, err)
	}
}

func TestSettingsAndQueries(t *testing.T) {
	d := startDaemon(t, daemonOptions{})
	s := d.connect(0)
	d.command("draft.save", map[string]any{"key": "new", "payload": map[string]string{"text": "下書き"}})
	d.command("draft.save", map[string]any{"key": "sent", "payload": "x"})
	d.command("draft.save", map[string]any{"key": "sent", "payload": nil})
	d.command("preferences.save", map[string]any{"key": "sidebar.collapsed", "value": true})
	d.command("preferences.save", map[string]any{"key": "sidebar.collapsed", "value": nil})
	d.command("preferences.save", map[string]any{"key": "repositoryCommand", "value": []string{"echo", "/workspace/example/demo-app"}})
	b := d.connect(6).bootstrap
	if b.Seq != 6 || len(b.Drafts) != 1 || string(b.Drafts["new"]) != `{"text":"下書き"}` || len(b.Preferences) != 1 {
		t.Errorf("bootstrap = %+v", b)
	}

	repositories := d.query("discovery.repos", map[string]string{})
	if string(repositories.Data) != `{"repositories":[{"path":"/workspace/example/demo-app","name":"example/demo-app"}]}` {
		t.Errorf("repositories = %+v", repositories)
	}
	if failed := d.query("discovery.worktrees", map[string]string{"repository": "demo-app"}); failed.Error == "" {
		t.Errorf("worktrees = %+v", failed)
	}
	probed := d.query("target.probe", map[string]string{"target": "example"})
	var target acp.TargetInfo
	if err := json.Unmarshal(probed.Data, &target); err != nil || target.ID != "example" || len(target.ConfigOptions) != 3 || target.Modes == nil {
		t.Errorf("probe = %+v, %v", probed, err)
	}
	configured := d.query("target.probe", map[string]any{"target": "example", "configOptions": map[string]string{"model": "large"}})
	if err := json.Unmarshal(configured.Data, &target); err != nil || strings.Contains(string(target.ConfigOptions[1]), "persistent") {
		t.Errorf("configured probe = %+v, %v", configured, err)
	}
	if invalid := d.query("target.probe", map[string]any{"target": "example", "configOptions": map[string]int{"model": 1}}); invalid.Error == "" {
		t.Errorf("invalid probe = %+v", invalid)
	}
	if announced := s.until(store.TargetUpdated); announced.Seq != 7 || announced.Kind != store.TargetUpdated || announced.SessionID != "" {
		t.Errorf("announced = %+v", announced)
	} else if updated := field[acp.TargetInfo](t, announced); updated.ID != "example" || len(updated.ConfigOptions) != 3 || updated.Modes == nil {
		t.Errorf("updated target = %+v", updated)
	}
	after := d.connect(0)
	if !strings.Contains(string(after.bootstrap.Targets[0].ConfigOptions[1]), "persistent") {
		t.Errorf("a configured probe replaced the baseline: %+v", after.bootstrap.Targets)
	}
	if after.bootstrap.Seq != 7 || len(after.bootstrap.Targets[0].ConfigOptions) != 3 {
		t.Errorf("queries were persisted or the baseline was not projected: %+v", after.bootstrap)
	}
}

func TestDuplicateCreateMakesOneWorktree(t *testing.T) {
	repository := filepath.Join(t.TempDir(), "demo-app")
	for _, args := range [][]string{
		{"init", "--initial-branch=main", repository},
		{"-C", repository, "-c", "user.name=Operator", "-c", "user.email=operator@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "--message=initial"},
	} {
		if output, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, output)
		}
	}
	dataDir := t.TempDir()
	d := startDaemon(t, daemonOptions{dataDir: dataDir})
	s := d.connect(0)
	for range 2 {
		if status, body := d.post("create", "session.create", map[string]any{"target": "example", "repository": repository, "newWorktree": true}); status != http.StatusAccepted {
			t.Fatalf("create = %d %s", status, body)
		}
	}
	session := s.created()
	entries, err := os.ReadDir(filepath.Join(dataDir, "worktrees"))
	if err != nil || len(entries) != 1 || filepath.Base(session.Cwd) != entries[0].Name() || session.Branch == "" {
		t.Errorf("session = %+v, worktrees = %v, %v", session, entries, err)
	}
}
