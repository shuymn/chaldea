package tunnel

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

const (
	version    = "2026.12.2"
	releaseURL = "https://github.com/cloudflare/cloudflared/releases/download/" + version + "/"
	binaryName = "cloudflared"

	downloadTimeout  = 10 * time.Minute
	maxDownloadBytes = 100 << 20
)

type asset struct {
	name     string
	sha256   string
	archived bool
}

var assets = map[string]asset{
	"darwin-arm64": {"cloudflared-darwin-arm64.tgz", "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3", true},
	"darwin-amd64": {"cloudflared-darwin-amd64.tgz", "f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97", true},
	"linux-arm64":  {"cloudflared-linux-arm64", "4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947", false},
	"linux-amd64":  {"cloudflared-linux-amd64", "758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2", false},
}

type installer struct {
	dataDir  string
	source   string
	platform string
	assets   map[string]asset
	maxBytes int64
}

func newInstaller(dataDir string) installer {
	return installer{
		dataDir: dataDir, source: releaseURL, platform: runtime.GOOS + "-" + runtime.GOARCH,
		assets: assets, maxBytes: maxDownloadBytes,
	}
}

func (i installer) path() string {
	return filepath.Join(i.dataDir, "tools", "cloudflared", version, i.platform, binaryName)
}

func (i installer) install(ctx context.Context) (string, error) {
	path := i.path()
	if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
		return path, nil
	}
	release, supported := i.assets[i.platform]
	if !supported {
		return "", fmt.Errorf("cloudflared is not available for %s", i.platform)
	}
	content, err := i.download(ctx, release)
	if err != nil {
		return "", fmt.Errorf("download cloudflared: %w", err)
	}
	binary := io.Reader(bytes.NewReader(content))
	if release.archived {
		if binary, err = extract(binary); err != nil {
			return "", fmt.Errorf("extract cloudflared: %w", err)
		}
	}
	if err := write(path, binary); err != nil {
		return "", fmt.Errorf("install cloudflared: %w", err)
	}
	return path, nil
}

func (i installer) download(ctx context.Context, release asset) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, downloadTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, i.source+release.name, nil)
	if err != nil {
		return nil, err
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("unexpected status %s", response.Status)
	}
	content, err := io.ReadAll(io.LimitReader(response.Body, i.maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(content)) > i.maxBytes {
		return nil, fmt.Errorf("%s is larger than %d bytes", release.name, i.maxBytes)
	}
	if sum := sha256.Sum256(content); hex.EncodeToString(sum[:]) != release.sha256 {
		return nil, fmt.Errorf("the checksum of %s does not match the pinned release", release.name)
	}
	return content, nil
}

func extract(archive io.Reader) (io.Reader, error) {
	plain, err := gzip.NewReader(archive)
	if err != nil {
		return nil, err
	}
	files := tar.NewReader(plain)
	for {
		header, err := files.Next()
		if err != nil {
			return nil, fmt.Errorf("find %s: %w", binaryName, err)
		}
		if header.Typeflag == tar.TypeReg && filepath.Clean(header.Name) == binaryName {
			return files, nil
		}
	}
}

func write(path string, binary io.Reader) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	partial := path + ".partial"
	file, err := os.OpenFile(partial, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o700)
	if err != nil {
		return err
	}
	_, err = io.Copy(file, binary)
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(partial, path)
	}
	if err != nil {
		os.Remove(partial)
	}
	return err
}
