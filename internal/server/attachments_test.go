package server

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/shuymn/chaldea/internal/attachments"
	"github.com/shuymn/chaldea/internal/auth"
	"github.com/shuymn/chaldea/internal/store"
)

func TestAttachmentsAreUploadedAndDelivered(t *testing.T) {
	dataDir := t.TempDir()
	st, err := store.Open(t.Context(), dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	const token = "example-token"
	handler := auth.Middleware(auth.Config{Capability: auth.NewCapability(), DeviceToken: token}, New(Options{Assets: fstest.MapFS{}, Attachments: attachments.New(filepath.Join(dataDir, "attachments"), st)}))
	request := func(method, path, authorization string, body []byte) *http.Response {
		r := httptest.NewRequest(method, path, bytes.NewReader(body))
		if authorization != "" {
			r.Header.Set("Authorization", "Bearer "+authorization)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w.Result()
	}
	var content bytes.Buffer
	if err := png.Encode(&content, image.NewGray(image.Rect(0, 0, 3, 2))); err != nil {
		t.Fatal(err)
	}

	response := request("POST", "/api/attachments?name=%E5%9B%B3.png", token, content.Bytes())
	var uploaded struct {
		Attachment store.Attachment `json:"attachment"`
	}
	if err := json.NewDecoder(response.Body).Decode(&uploaded); err != nil {
		t.Fatal(err)
	}
	attachment := uploaded.Attachment
	if response.StatusCode != http.StatusCreated || attachment.Name != "図.png" || attachment.MimeType != "image/png" || attachment.Width != 3 || attachment.Height != 2 {
		t.Fatalf("uploaded = %d %+v", response.StatusCode, attachment)
	}

	path := "/attachments/" + attachment.ID
	for _, method := range []string{"GET", "HEAD"} {
		response := request(method, path, token, nil)
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		if response.StatusCode != http.StatusOK || method == "GET" && !bytes.Equal(body, content.Bytes()) || method == "HEAD" && len(body) > 0 {
			t.Errorf("%s = %d with %d bytes", method, response.StatusCode, len(body))
		}
		for header, want := range map[string]string{
			"Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
			"Content-Type":            "image/png", "Content-Length": strconv.Itoa(content.Len()),
			"Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff", "Content-Disposition": "",
		} {
			if got := response.Header.Get(header); got != want {
				t.Errorf("%s %s = %q, want %q", method, header, got, want)
			}
		}
	}
	if disposition := request("GET", path+"?download=1", token, nil).Header.Get("Content-Disposition"); !strings.HasPrefix(disposition, "attachment; filename") {
		t.Errorf("disposition = %q", disposition)
	}

	for _, tt := range []struct {
		name, method, path, authorization string
		body                              []byte
		status                            int
	}{
		{"unauthorized upload", "POST", "/api/attachments", "", content.Bytes(), http.StatusUnauthorized},
		{"unauthorized download", "GET", path, "wrong", nil, http.StatusUnauthorized},
		{"missing", "GET", "/attachments/missing", token, nil, http.StatusNotFound},
		{"traversal", "GET", "/attachments/..%2Fchaldea", token, nil, http.StatusNotFound},
		{"not an image", "POST", "/api/attachments?name=x.png", token, []byte("text"), http.StatusUnsupportedMediaType},
		{"too large", "POST", "/api/attachments", token, make([]byte, attachments.MaxBytes+1), http.StatusRequestEntityTooLarge},
	} {
		if got := request(tt.method, tt.path, tt.authorization, tt.body).StatusCode; got != tt.status {
			t.Errorf("%s = %d, want %d", tt.name, got, tt.status)
		}
	}
}
