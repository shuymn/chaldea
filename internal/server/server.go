package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"strings"
)

const maxCommandBytes = 1 << 20

type Command struct {
	RequestID string
	Payload   json.RawMessage
}

type CommandSink interface {
	Submit(ctx context.Context, command Command) error
}

type Options struct {
	Assets   fs.FS
	Widgets  WidgetProvider
	Commands CommandSink
	Events   http.Handler
	PTY      http.Handler
}

func New(opts Options) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", health)
	mux.Handle("POST /api/commands", commandHandler{sink: opts.Commands})
	mux.Handle("GET /ws", socketHandler(opts.Events))
	mux.Handle("GET /ws/pty", socketHandler(opts.PTY))
	mux.Handle("GET /widgets/{id}", widgetHandler{provider: opts.Widgets})
	mux.Handle("GET /", assetHandler{assets: opts.Assets})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		mux.ServeHTTP(w, r)
	})
}

func health(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type commandHandler struct {
	sink CommandSink
}

func (h commandHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	payload, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxCommandBytes))
	if tooLarge := (*http.MaxBytesError)(nil); errors.As(err, &tooLarge) {
		writeError(w, http.StatusRequestEntityTooLarge, "command is too large")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, "command could not be read")
		return
	}
	var envelope struct {
		RequestID string `json:"requestId"`
	}
	if err := json.Unmarshal(payload, &envelope); err != nil {
		writeError(w, http.StatusBadRequest, "command must be a JSON object")
		return
	}
	if strings.TrimSpace(envelope.RequestID) == "" {
		writeError(w, http.StatusBadRequest, "requestId is required")
		return
	}
	if err := h.sink.Submit(r.Context(), Command{RequestID: envelope.RequestID, Payload: payload}); err != nil {
		writeError(w, http.StatusInternalServerError, "command could not be accepted")
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"requestId": envelope.RequestID})
}

func socketHandler(handler http.Handler) http.Handler {
	if handler != nil {
		return handler
	}
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusNotImplemented, "stream is not available")
	})
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}
