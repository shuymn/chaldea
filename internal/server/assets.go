package server

import (
	"bytes"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"
)

const appContentSecurityPolicy = "script-src 'self' 'wasm-unsafe-eval'"

var assetContentTypes = map[string]string{
	".css":   "text/css; charset=utf-8",
	".html":  "text/html; charset=utf-8",
	".ico":   "image/x-icon",
	".js":    "text/javascript; charset=utf-8",
	".json":  "application/json",
	".png":   "image/png",
	".svg":   "image/svg+xml",
	".wasm":  "application/wasm",
	".woff2": "font/woff2",
}

type assetHandler struct {
	assets fs.FS
}

func (h assetHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/")
	if name == "" {
		requested, _, _ := strings.Cut(r.RequestURI, "?")
		if !strings.HasSuffix(requested, "/") {
			http.Redirect(w, r, "/"+path.Base(requested)+"/", http.StatusTemporaryRedirect)
			return
		}
		name = "index.html"
	}
	content, err := fs.ReadFile(h.assets, name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	extension := path.Ext(name)
	if contentType, ok := assetContentTypes[extension]; ok {
		w.Header().Set("Content-Type", contentType)
	}
	if extension == ".html" || extension == ".js" {
		w.Header().Set("Content-Security-Policy", appContentSecurityPolicy)
	}
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(content))
}
