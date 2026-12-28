package server

import (
	"context"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/shuymn/chaldea/internal/hostrunner"
)

const (
	maxPreviewBytes = 1 << 20
	previewTimeout  = 2 * time.Minute

	fileContentSecurityPolicy = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"
)

type fileKind string

const (
	fileMarkdown  fileKind = "markdown"
	fileCode      fileKind = "code"
	fileImage     fileKind = "image"
	fileBinary    fileKind = "binary"
	fileDirectory fileKind = "directory"
)

var (
	imageContentTypes = map[string]string{
		".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
		".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".avif": "image/avif",
	}
	markdownExtensions = []string{".md", ".markdown"}
	opaqueExtensions   = []string{".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".zst", ".pdf"}
)

type FileSource interface {
	OpenFile(ctx context.Context, sessionID, path string) (*hostrunner.File, error)
}

type filePreview struct {
	Path      string   `json:"path"`
	Name      string   `json:"name"`
	Size      int64    `json:"size"`
	Kind      fileKind `json:"kind"`
	Truncated bool     `json:"truncated,omitempty"`
	Content   *string  `json:"content,omitempty"`
}

func extensionOf(path string) string { return strings.ToLower(filepath.Ext(path)) }

func (d *Dispatcher) OpenFile(ctx context.Context, sessionID, path string) (*hostrunner.File, error) {
	return d.openFile(ctx, sessionID, path, hostrunner.WholeFile)
}

func (d *Dispatcher) openFile(ctx context.Context, sessionID, path string, limit int64) (*hostrunner.File, error) {
	session, err := d.Store.Session(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	host, err := d.Runner.Host(ctx, session.Host)
	if err != nil {
		return nil, err
	}
	return host.OpenFile(ctx, hostrunner.ResolvePath(session.Cwd, path), limit)
}

func (d *Dispatcher) previewFile(ctx context.Context, sessionID, path string) (filePreview, error) {
	extension := extensionOf(path)
	image := imageContentTypes[extension] != ""
	limit := int64(maxPreviewBytes)
	if image || slices.Contains(opaqueExtensions, extension) {
		limit = 0
	}
	ctx, cancel := context.WithTimeout(ctx, previewTimeout)
	defer cancel()
	file, err := d.openFile(ctx, sessionID, path, limit)
	if err != nil {
		return filePreview{}, err
	}
	defer file.Close()
	preview := filePreview{Path: file.Path, Name: file.Name(), Size: file.Size, Kind: fileBinary}
	switch {
	case file.Directory:
		preview.Kind = fileDirectory
		return preview, nil
	case image:
		preview.Kind = fileImage
		return preview, nil
	case file.Size > limit:
		preview.Truncated = file.Size > maxPreviewBytes
		return preview, nil
	}
	content, err := file.Content()
	if err != nil {
		return filePreview{}, err
	}
	text := string(content)
	if !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return preview, nil
	}
	preview.Content, preview.Kind = &text, fileCode
	if slices.Contains(markdownExtensions, extension) {
		preview.Kind = fileMarkdown
	}
	return preview, nil
}

type cancellableReader struct {
	ctx context.Context
	io.Reader
}

func (r cancellableReader) Read(buffer []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(buffer)
}

type fileHandler struct {
	source FileSource
}

func (h fileHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	header := w.Header()
	header.Set("Content-Security-Policy", fileContentSecurityPolicy)
	query := r.URL.Query()
	file, err := h.source.OpenFile(r.Context(), r.PathValue("sessionId"), query.Get("path"))
	if err != nil {
		writeError(w, commandStatus(classified(err)), err.Error())
		return
	}
	defer file.Close()
	if file.Directory {
		writeError(w, http.StatusBadRequest, "the path is a directory")
		return
	}
	contentType, image := imageContentTypes[extensionOf(file.Path)]
	if !image {
		contentType = "application/octet-stream"
	}
	if !image || query.Get("download") == "1" {
		header.Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": file.Name()}))
	}
	header.Set("Content-Type", contentType)
	header.Set("Content-Length", strconv.FormatInt(file.Size, 10))
	header.Set("Cache-Control", "no-cache")
	if r.Method == http.MethodHead {
		return
	}
	if _, err := io.CopyN(w, cancellableReader{r.Context(), file}, file.Size); err != nil {
		slog.Debug("a file could not be delivered", "error", err)
	}
}
