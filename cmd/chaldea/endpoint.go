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
	if err := replaceFile(path, content); err != nil {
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

func replaceFile(path string, content []byte) (err error) {
	file, err := os.CreateTemp(filepath.Dir(path), ".daemon-*.json")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, os.Remove(file.Name()))
		}
	}()
	_, writeErr := file.Write(content)
	if err := errors.Join(file.Chmod(0o600), writeErr, file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}
