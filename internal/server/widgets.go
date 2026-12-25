package server

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"regexp"
)

var (
	ErrWidgetNotFound = errors.New("widget not found")
	widgetIDPattern   = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
)

type WidgetProvider interface {
	Widget(ctx context.Context, id string) ([]byte, error)
}

type FileWidgets struct {
	Root fs.FS
}

func (f FileWidgets) Widget(_ context.Context, id string) ([]byte, error) {
	content, err := fs.ReadFile(f.Root, id+".html")
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrWidgetNotFound
	}
	return content, err
}

type widgetHandler struct {
	provider WidgetProvider
}

func (h widgetHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !widgetIDPattern.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	content, err := h.provider.Widget(r.Context(), id)
	if errors.Is(err, ErrWidgetNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, "widget could not be read", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Write(content)
}
