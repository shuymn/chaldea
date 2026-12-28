package server

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/store"
)

type recordingSink struct {
	commands []Command
	err      error
}

func (s *recordingSink) Submit(_ context.Context, command Command) error {
	s.commands = append(s.commands, command)
	return s.err
}

func newHandler(sink CommandSink) http.Handler {
	return New(Options{
		Assets: fstest.MapFS{
			"index.html":         {Data: []byte("<!doctype html><title>app</title>")},
			"assets/app.js":      {Data: []byte("export {}")},
			"assets/worker.js":   {Data: []byte("postMessage(1)")},
			"assets/app.css":     {Data: []byte("body{}")},
			"assets/module.wasm": {Data: []byte("\x00asm\x01\x00\x00\x00")},
			"favicon.ico":        {Data: []byte("\x00\x00\x01\x00")},
			"favicon-32.png":     {Data: []byte("\x89PNG\r\n\x1a\n")},
		},
		Widgets: FileWidgets{Root: fstest.MapFS{
			"example.html": {Data: []byte("<script>1</script>")},
		}},
		Commands: sink,
	})
}

func do(handler http.Handler, method, target, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(method, target, strings.NewReader(body)))
	return w
}

func TestDelivery(t *testing.T) {
	handler := newHandler(&recordingSink{})
	for _, tt := range []struct {
		path        string
		status      int
		contentType string
		csp         string
	}{
		{"/", 200, "text/html; charset=utf-8", appContentSecurityPolicy},
		{"/index.html", 200, "text/html; charset=utf-8", appContentSecurityPolicy},
		{"/assets/app.js", 200, "text/javascript; charset=utf-8", appContentSecurityPolicy},
		{"/assets/worker.js", 200, "text/javascript; charset=utf-8", appContentSecurityPolicy},
		{"/assets/app.css", 200, "text/css; charset=utf-8", ""},
		{"/assets/module.wasm", 200, "application/wasm", ""},
		{"/favicon.ico", 200, "image/x-icon", ""},
		{"/favicon-32.png", 200, "image/png", ""},
		{"/widgets/example", 200, "text/html; charset=utf-8", ""},
		{"/widgets/missing", 404, "text/plain; charset=utf-8", ""},
		{"/widgets/..%2Fexample", 404, "text/plain; charset=utf-8", ""},
		{"/assets", 404, "text/plain; charset=utf-8", ""},
		{"/api/missing", 404, "text/plain; charset=utf-8", ""},
	} {
		t.Run(tt.path, func(t *testing.T) {
			w := do(handler, "GET", tt.path, "")
			if w.Code != tt.status {
				t.Errorf("status = %d, want %d", w.Code, tt.status)
			}
			if got := w.Header().Get("Content-Type"); got != tt.contentType {
				t.Errorf("content type = %q, want %q", got, tt.contentType)
			}
			if got := w.Header().Get("Content-Security-Policy"); got != tt.csp {
				t.Errorf("csp = %q, want %q", got, tt.csp)
			}
		})
	}
}

func TestIndexRedirectsStrippedPrefixToDirectory(t *testing.T) {
	r := httptest.NewRequest("GET", "/prefix", nil)
	r.URL.Path = "/"
	w := httptest.NewRecorder()
	newHandler(&recordingSink{}).ServeHTTP(w, r)
	if w.Code != http.StatusTemporaryRedirect || w.Header().Get("Location") != "/prefix/" {
		t.Errorf("got %d %q", w.Code, w.Header().Get("Location"))
	}
}

func TestHealth(t *testing.T) {
	w := do(newHandler(&recordingSink{}), "GET", "/api/health", "")
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"ok":true}` {
		t.Errorf("got %d %s", w.Code, w.Body)
	}
}

func TestCommands(t *testing.T) {
	const valid = `{"requestId":"request-1","type":"example","payload":{"key":"value"}}`
	for _, tt := range []struct {
		name      string
		body      string
		sinkErr   error
		status    int
		submitted int
	}{
		{"accepted", valid, nil, 202, 1},
		{"sink failure", valid, errors.New("unavailable"), 500, 1},
		{"invalid command", valid, ErrInvalidCommand, 400, 1},
		{"unknown session", valid, store.ErrSessionNotFound, 404, 1},
		{"busy session", valid, acp.ErrBusy, 409, 1},
		{"missing type", `{"requestId":"request-1"}`, nil, 400, 0},
		{"missing request id", `{"type":"example"}`, nil, 400, 0},
		{"blank request id", `{"requestId":" ","type":"example"}`, nil, 400, 0},
		{"numeric request id", `{"requestId":1}`, nil, 400, 0},
		{"malformed", `{`, nil, 400, 0},
		{"null", `null`, nil, 400, 0},
		{"too large", `{"requestId":"` + strings.Repeat("x", maxCommandBytes) + `"}`, nil, 413, 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			sink := &recordingSink{err: tt.sinkErr}
			w := do(newHandler(sink), "POST", "/api/commands", tt.body)
			if w.Code != tt.status || len(sink.commands) != tt.submitted {
				t.Fatalf("got %d with %d submitted, want %d with %d", w.Code, len(sink.commands), tt.status, tt.submitted)
			}
			if tt.submitted == 1 && (sink.commands[0].RequestID != "request-1" || sink.commands[0].Type != "example" || string(sink.commands[0].Payload) != `{"key":"value"}`) {
				t.Errorf("command = %+v", sink.commands[0])
			}
		})
	}
}

type countingSink struct{ submitted atomic.Int32 }

func (s *countingSink) Submit(context.Context, Command) error {
	s.submitted.Add(1)
	return nil
}

func TestCompleteCommandsOutliveTheirConnection(t *testing.T) {
	sink := &countingSink{}
	server := httptest.NewServer(newHandler(sink))
	body := `{"requestId":"request-1","type":"example","payload":"` + strings.Repeat("x", 200_000) + `"}`
	const commands = 50
	for range commands {
		connection, err := net.Dial("tcp", server.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		_, writeErr := fmt.Fprintf(connection, "POST /api/commands HTTP/1.1\r\nHost: example\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
		if err := errors.Join(writeErr, connection.Close()); err != nil {
			t.Fatal(err)
		}
	}
	for deadline := time.Now().Add(waitTimeout); sink.submitted.Load() < commands && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	server.Close()
	if submitted := sink.submitted.Load(); submitted != commands {
		t.Errorf("submitted %d of %d commands", submitted, commands)
	}
}

func TestSocketHooks(t *testing.T) {
	hook := func(status int) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) })
	}
	hooked := New(Options{Assets: fstest.MapFS{}, Events: hook(299), PTY: hook(298)})
	for path, want := range map[string]int{"/ws": 299, "/ws/pty": 298} {
		if got := do(hooked, "GET", path, "").Code; got != want {
			t.Errorf("hooked %s = %d, want %d", path, got, want)
		}
		if got := do(newHandler(&recordingSink{}), "GET", path, "").Code; got != http.StatusNotImplemented {
			t.Errorf("unhooked %s = %d", path, got)
		}
	}
}
