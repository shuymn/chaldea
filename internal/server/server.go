package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"strings"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/attachments"
	"github.com/shuymn/chaldea/internal/auth"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/pty"
	"github.com/shuymn/chaldea/internal/store"
)

const maxCommandBytes = 16 << 20

var ErrInvalidCommand = errors.New("invalid command")

type Command struct {
	RequestID string          `json:"requestId"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

type CommandSink interface {
	Submit(ctx context.Context, command Command) error
}

type QuerySource interface {
	Query(ctx context.Context, command Command) (any, error)
}

type Options struct {
	Assets      fs.FS
	Widgets     WidgetProvider
	Commands    CommandSink
	Queries     QuerySource
	Files       FileSource
	Attachments AttachmentLibrary
	Events      http.Handler
	PTY         http.Handler
}

func New(opts Options) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", health)
	mux.Handle("POST /api/commands", commandHandler{sink: opts.Commands})
	if opts.Queries != nil {
		mux.Handle("POST /api/queries", queryHandler{source: opts.Queries})
	}
	if opts.Files != nil {
		mux.Handle("GET /files/{sessionId}", fileHandler{source: opts.Files})
	}
	if opts.Attachments != nil {
		handler := attachmentHandler{library: opts.Attachments}
		mux.HandleFunc("POST /api/attachments", handler.upload)
		mux.HandleFunc("GET /attachments/{id}", handler.deliver)
	}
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
	command, ok := readCommand(w, r)
	if !ok {
		return
	}
	if strings.TrimSpace(command.RequestID) == "" || command.Type == "" {
		writeError(w, http.StatusBadRequest, "requestId and type are required")
		return
	}
	if refuseRevoked(w, r) {
		return
	}
	if err := h.sink.Submit(r.Context(), command); err != nil {
		status := commandStatus(err)
		text := err.Error()
		if status == http.StatusInternalServerError {
			slog.Error("command failed", "type", command.Type, "error", err)
			text = "command could not be accepted"
		}
		writeError(w, status, text)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"requestId": command.RequestID})
}

type queryHandler struct {
	source QuerySource
}

func (h queryHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	command, ok := readCommand(w, r)
	if !ok {
		return
	}
	data, err := h.source.Query(r.Context(), command)
	if err != nil {
		writeError(w, commandStatus(err), err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": data})
}

func readCommand(w http.ResponseWriter, r *http.Request) (command Command, ok bool) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxCommandBytes))
	if tooLarge := (*http.MaxBytesError)(nil); errors.As(err, &tooLarge) {
		writeError(w, http.StatusRequestEntityTooLarge, "command is too large")
		return command, false
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, "command could not be read")
		return command, false
	}
	if err := json.Unmarshal(body, &command); err != nil {
		writeError(w, http.StatusBadRequest, "command must be a JSON object")
		return command, false
	}
	return command, true
}

func refuseRevoked(w http.ResponseWriter, r *http.Request) bool {
	err := context.Cause(r.Context())
	if !errors.Is(err, auth.ErrRevoked) {
		return false
	}
	writeError(w, http.StatusUnauthorized, err.Error())
	return true
}

func commandStatus(err error) int {
	switch {
	case errors.Is(err, ErrInvalidCommand):
		return http.StatusBadRequest
	case errors.Is(err, ErrForbidden):
		return http.StatusForbidden
	case errors.Is(err, store.ErrSessionNotFound), errors.Is(err, store.ErrArtifactNotFound), errors.Is(err, store.ErrAttachmentNotFound), errors.Is(err, pty.ErrNotFound), errors.Is(err, hostrunner.ErrFileNotFound):
		return http.StatusNotFound
	case errors.Is(err, acp.ErrBusy):
		return http.StatusConflict
	case errors.Is(err, attachments.ErrTooLarge):
		return http.StatusRequestEntityTooLarge
	case errors.Is(err, attachments.ErrInvalid):
		return http.StatusUnsupportedMediaType
	default:
		return http.StatusInternalServerError
	}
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
