package mcp

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/config"
)

const (
	path              = "/mcp"
	maxRequestBytes   = 16 << 20
	readHeaderTimeout = 10 * time.Second
	keepAliveInterval = 15 * time.Second
	fallbackProtocol  = "2025-03-26"

	codeParse          = -32700
	codeInvalidRequest = -32600
	codeMethodNotFound = -32601
	codeInvalidParams  = -32602
)

var protocolVersions = []string{"2024-11-05", "2025-03-26", "2025-06-18"}

type caller struct {
	sessionID string
	turn      context.Context
	abort     context.CancelCauseFunc
}

type Gateway struct {
	listener net.Listener
	server   *http.Server
	backend  Backend

	keepAlive time.Duration

	mu      sync.Mutex
	callers map[string]*caller
}

func Listen() (*Gateway, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	g := &Gateway{listener: listener, keepAlive: keepAliveInterval, callers: map[string]*caller{}}
	mux := http.NewServeMux()
	mux.Handle("POST "+path, g)
	g.server = &http.Server{ReadHeaderTimeout: readHeaderTimeout, Handler: mux}
	return g, nil
}

func (g *Gateway) Serve(backend Backend) error {
	g.backend = backend
	if err := g.server.Serve(g.listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func (g *Gateway) Close() error {
	g.mu.Lock()
	for token := range g.callers {
		g.revoke(token)
	}
	g.mu.Unlock()
	return errors.Join(g.server.Close(), ignoreClosed(g.listener.Close()))
}

func ignoreClosed(err error) error {
	if errors.Is(err, net.ErrClosed) {
		return nil
	}
	return err
}

func (g *Gateway) Port() int { return g.listener.Addr().(*net.TCPAddr).Port }

func (g *Gateway) Register(sessionID string) (token string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	token = rand.Text()
	g.callers[token] = newCaller(sessionID)
	return token
}

func newCaller(sessionID string) *caller {
	c := &caller{sessionID: sessionID}
	c.turn, c.abort = context.WithCancelCause(context.Background())
	return c
}

func (g *Gateway) AbortTurn(token string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if c, registered := g.callers[token]; registered {
		c.abort(acp.ErrTurnStopped)
		g.callers[token] = newCaller(c.sessionID)
	}
}

func (g *Gateway) Revoke(token string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.revoke(token)
}

func (g *Gateway) revoke(token string) {
	if c, registered := g.callers[token]; registered {
		c.abort(acp.ErrTurnStopped)
		delete(g.callers, token)
	}
}

func (g *Gateway) authenticate(r *http.Request) (caller, bool) {
	scheme, presented, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	if !strings.EqualFold(scheme, "Bearer") {
		return caller{}, false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	var found *caller
	for token, c := range g.callers {
		if subtle.ConstantTimeCompare([]byte(token), []byte(presented)) == 1 {
			found = c
		}
	}
	if found == nil {
		return caller{}, false
	}
	return *found, true
}

type request struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *rpcError) Error() string { return e.Message }

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	calling, authenticated := g.authenticate(r)
	if !authenticated {
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	if err != nil {
		http.Error(w, "the request could not be read", http.StatusBadRequest)
		return
	}
	var message request
	if err := json.Unmarshal(body, &message); err != nil {
		code := codeInvalidRequest
		if !json.Valid(body) {
			code = codeParse
		}
		writeResponse(w, http.StatusBadRequest, answer(nil, nil, &rpcError{code, "expected one JSON-RPC message"}))
		return
	}
	if len(message.ID) == 0 || message.Method == "" {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	ctx, cancel := context.WithCancelCause(calling.turn)
	defer cancel(nil)
	defer context.AfterFunc(r.Context(), func() { cancel(context.Cause(r.Context())) })()
	if message.Method == "tools/call" && strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
		g.stream(w, func() response { return g.handle(ctx, calling.sessionID, message) })
		return
	}
	writeResponse(w, http.StatusOK, g.handle(ctx, calling.sessionID, message))
}

func (g *Gateway) handle(ctx context.Context, sessionID string, message request) response {
	result, err := g.dispatch(ctx, sessionID, message)
	return answer(message.ID, result, err)
}

func answer(id json.RawMessage, result any, err error) response {
	r := response{JSONRPC: "2.0", ID: id}
	if id == nil {
		r.ID = json.RawMessage("null")
	}
	if err == nil {
		r.Result = result
		return r
	}
	if !errors.As(err, &r.Error) {
		r.Error = &rpcError{codeInvalidParams, err.Error()}
	}
	return r
}

func writeResponse(w http.ResponseWriter, status int, r response) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(r); err != nil {
		slog.Debug("an MCP response could not be delivered", "error", err)
	}
}

func (g *Gateway) stream(w http.ResponseWriter, run func() response) {
	controller := http.NewResponseController(w)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	send := func(format string, args ...any) {
		_, err := fmt.Fprintf(w, format, args...)
		if err = errors.Join(err, controller.Flush()); err != nil {
			slog.Debug("an MCP response could not be delivered", "error", err)
		}
	}
	send(": working\n\n")
	finished := make(chan response, 1)
	go func() { finished <- run() }()
	ticker := time.NewTicker(g.keepAlive)
	defer ticker.Stop()
	for {
		select {
		case r := <-finished:
			encoded, err := json.Marshal(r)
			if err != nil {
				slog.Error("an MCP response could not be encoded", "error", err)
				return
			}
			send("event: message\ndata: %s\n\n", encoded)
			return
		case <-ticker.C:
			send(": working\n\n")
		}
	}
}

func (g *Gateway) dispatch(ctx context.Context, sessionID string, message request) (any, error) {
	switch message.Method {
	case "initialize":
		var params struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		if len(message.Params) > 0 {
			if err := json.Unmarshal(message.Params, &params); err != nil {
				return nil, err
			}
		}
		if !slices.Contains(protocolVersions, params.ProtocolVersion) {
			params.ProtocolVersion = fallbackProtocol
		}
		return map[string]any{
			"protocolVersion": params.ProtocolVersion,
			"capabilities":    map[string]any{"tools": struct{}{}},
			"serverInfo":      map[string]string{"name": config.MCPServerName, "version": config.Version},
		}, nil
	case "ping":
		return struct{}{}, nil
	case "tools/list":
		tools, err := g.backend.tools(ctx, sessionID)
		return map[string]any{"tools": tools}, err
	case "tools/call":
		return g.backend.call(ctx, sessionID, message.Params)
	default:
		return nil, &rpcError{codeMethodNotFound, "method not found: " + message.Method}
	}
}
