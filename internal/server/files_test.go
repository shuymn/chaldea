package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/shuymn/chaldea/internal/hostrunner/sshtest"
)

func (d *daemon) file(session, query string) (*http.Response, []byte) {
	d.t.Helper()
	response, err := http.Get(d.url + "/files/" + session + "?" + query)
	if err != nil {
		d.t.Fatal(err)
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil {
		d.t.Fatal(err)
	}
	return response, content
}

func TestFilesAreReadOnTheHostOfTheirSession(t *testing.T) {
	ssh := sshtest.Install(t)
	d := startDaemon(t, daemonOptions{ssh: ssh.Binary})
	s := d.connect(0)
	t.Setenv("HOME", ssh.Home)
	if err := os.WriteFile(filepath.Join(ssh.Home, "targets.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(t.TempDir(), "workspace")
	d.command("host.save", object{"id": "", "scratchDir": workspace})
	d.command("host.save", object{"id": "devbox", "name": "Devbox", "address": sshtest.Address, "scratchDir": workspace})
	archive := append([]byte("PK\x03\x04"), bytes.Repeat([]byte{0, 0xff}, 1<<20)...)
	for _, host := range []string{"", "devbox"} {
		session := d.createSession(s, object{"host": host}).ID
		for name, content := range map[string][]byte{
			"src/main.go": []byte("package main\n"), "docs/README.MD": []byte("# 題\n"), "empty.txt": {}, "nul.txt": []byte("a\x00b"),
			"latin.txt": []byte("caf\xe9"), "big.log": bytes.Repeat([]byte("x"), 1<<20+1), "dist/アプリ \"1\".zip": archive,
			"logo.svg": []byte("<svg onload='x'/>"), "page.html": []byte("<script></script>"), "doc.pdf": []byte("%PDF"),
		} {
			path := filepath.Join(workspace, name)
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, content, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		for path, want := range map[string]filePreview{
			"src/../src/main.go":          {Name: "main.go", Size: 13, Kind: fileCode, Content: pointer("package main\n")},
			workspace + "/docs/README.MD": {Name: "README.MD", Size: 6, Kind: fileMarkdown, Content: pointer("# 題\n")},
			"empty.txt":                   {Name: "empty.txt", Kind: fileCode, Content: pointer("")},
			"nul.txt":                     {Name: "nul.txt", Size: 3, Kind: fileBinary},
			"latin.txt":                   {Name: "latin.txt", Size: 4, Kind: fileBinary},
			"big.log":                     {Name: "big.log", Size: 1<<20 + 1, Kind: fileBinary, Truncated: true},
			"dist/アプリ \"1\".zip":          {Name: "アプリ \"1\".zip", Size: int64(len(archive)), Kind: fileBinary, Truncated: true},
			"doc.pdf":                     {Name: "doc.pdf", Size: 4, Kind: fileBinary},
			"logo.svg":                    {Name: "logo.svg", Size: 17, Kind: fileImage},
			"src":                         {Name: "src", Kind: fileDirectory},
		} {
			want.Path = filepath.Join(workspace, filepath.Clean(strings.TrimPrefix(path, workspace)))
			expected, err := json.Marshal(object{"data": want})
			if err != nil {
				t.Fatal(err)
			}
			if status, body := d.ask("file.read", object{"sessionId": session, "path": path}); status != http.StatusOK || body != string(expected) {
				t.Errorf("%s on %q = %d %.300s, want %.300s", path, host, status, body, expected)
			}
		}
		if status, body := d.ask("file.read", object{"sessionId": session, "path": "~/targets.json"}); status != http.StatusOK || !strings.Contains(body, `"content":"{}"`) || !strings.Contains(body, ssh.Home+"/targets.json") {
			t.Errorf("a file at home on %q = %d %s", host, status, body)
		}
		d.command("artifact.register", object{"sessionId": session, "kind": "markdown", "title": "Targets", "path": "~/targets.json"})
		for path, want := range map[string]int{"missing.txt": 404, "": 400} {
			if status, body := d.ask("file.read", object{"sessionId": session, "path": path}); status != want {
				t.Errorf("%q on %q = %d %s", path, host, status, body)
			}
		}

		zip := url.QueryEscape("dist/アプリ \"1\".zip")
		response, content := d.file(session, "download=1&path="+zip)
		if header := response.Header; response.StatusCode != 200 || !bytes.Equal(content, archive) || response.ContentLength != int64(len(archive)) ||
			!strings.HasPrefix(header.Get("Content-Disposition"), "attachment; filename*=utf-8''%E3%82%A2") || header.Get("X-Content-Type-Options") != "nosniff" ||
			!strings.HasPrefix(header.Get("Content-Security-Policy"), "sandbox; default-src 'none';") || header.Get("Content-Type") != "application/octet-stream" {
			t.Errorf("archive on %q = %d with %d bytes and %v", host, response.StatusCode, len(content), header)
		}
		for query, want := range map[string]string{
			"path=page.html": "attachment; filename=page.html", "path=src/main.go": "attachment; filename=main.go",
			"path=logo.svg": "", "path=logo.svg&download=1": "attachment; filename=logo.svg",
		} {
			if response, _ := d.file(session, query); response.StatusCode != 200 || response.Header.Get("Content-Disposition") != want {
				t.Errorf("%s on %q = %d %v", query, host, response.StatusCode, response.Header)
			}
		}
		if response, _ := d.file(session, "path=logo.svg"); response.Header.Get("Content-Type") != "image/svg+xml" {
			t.Errorf("image = %v", response.Header)
		}
		for query, want := range map[string]int{"path=missing": 404, "path=src": 400, "": 400} {
			if response, _ := d.file(session, query); response.StatusCode != want || response.Header.Get("Content-Security-Policy") == "" {
				t.Errorf("%q on %q = %d", query, host, response.StatusCode)
			}
		}
	}
	if response, _ := d.file("unknown", "path=x"); response.StatusCode != http.StatusNotFound {
		t.Errorf("an unknown session = %d", response.StatusCode)
	}
}

func pointer(text string) *string { return &text }
