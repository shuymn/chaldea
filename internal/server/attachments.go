package server

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"os"
	"time"

	"github.com/shuymn/chaldea/internal/attachments"
	"github.com/shuymn/chaldea/internal/store"
)

type AttachmentLibrary interface {
	Save(ctx context.Context, name string, content []byte) (store.Attachment, error)
	Open(ctx context.Context, id string) (store.Attachment, *os.File, error)
}

type attachmentHandler struct {
	library AttachmentLibrary
}

func (h attachmentHandler) upload(w http.ResponseWriter, r *http.Request) {
	content, err := io.ReadAll(http.MaxBytesReader(w, r.Body, attachments.MaxBytes))
	if refuseRevoked(w, r) {
		return
	}
	if tooLarge := (*http.MaxBytesError)(nil); errors.As(err, &tooLarge) {
		writeAttachmentError(w, r, attachments.ErrTooLarge, "")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, "attachment could not be read")
		return
	}
	attachment, err := h.library.Save(r.Context(), r.URL.Query().Get("name"), content)
	if err != nil {
		writeAttachmentError(w, r, err, "attachment could not be stored")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]store.Attachment{"attachment": attachment})
}

func (h attachmentHandler) deliver(w http.ResponseWriter, r *http.Request) {
	header := w.Header()
	header.Set("Content-Security-Policy", fileContentSecurityPolicy)
	attachment, file, err := h.library.Open(r.Context(), r.PathValue("id"))
	if err != nil {
		writeAttachmentError(w, r, err, "attachment could not be read")
		return
	}
	defer file.Close()
	if r.URL.Query().Get("download") == "1" {
		header.Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": attachment.Name}))
	}
	header.Set("Content-Type", attachment.MimeType)
	header.Set("Cache-Control", "private, max-age=31536000, immutable")
	http.ServeContent(w, r, "", time.Time{}, struct {
		cancellableReader
		io.Seeker
	}{cancellableReader{r.Context(), file}, file})
}

func writeAttachmentError(w http.ResponseWriter, r *http.Request, err error, internal string) {
	if refuseRevoked(w, r) {
		return
	}
	status := commandStatus(err)
	if status == http.StatusInternalServerError {
		slog.Error(internal, "error", err)
		writeError(w, status, internal)
		return
	}
	writeError(w, status, err.Error())
}
