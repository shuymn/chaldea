package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

const endpointName = "daemon.json"

type endpoint struct {
	PID int    `json:"pid"`
	URL string `json:"url"`
}

func publishEndpoint(dataDir, url string) (withdraw func() error, err error) {
	content, err := json.Marshal(endpoint{PID: os.Getpid(), URL: url})
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dataDir, endpointName)
	pending := path + ".pending"
	if err := os.Remove(pending); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	if err := os.WriteFile(pending, content, 0o600); err != nil {
		return nil, err
	}
	if err := os.Rename(pending, path); err != nil {
		return nil, err
	}
	return func() error {
		published, err := os.ReadFile(path)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil || !bytes.Equal(published, content) {
			return err
		}
		return os.Remove(path)
	}, nil
}
