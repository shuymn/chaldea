package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

var ErrArtifactNotFound = errors.New("artifact not found")

type ArtifactKind string

const (
	ArtifactWidget   ArtifactKind = "widget"
	ArtifactMarkdown ArtifactKind = "markdown"
)

type Artifact struct {
	ID    string       `json:"artifactId"`
	Kind  ArtifactKind `json:"kind"`
	Title string       `json:"title"`
	Path  string       `json:"path"`
}

func (s *Store) Artifact(ctx context.Context, sessionID, id string) (Artifact, error) {
	var artifact Artifact
	var payload string
	err := s.reader.QueryRowContext(ctx, `
		SELECT payload_json FROM events WHERE session_id = ? AND kind = ? AND payload_json ->> '$.artifactId' = ?`,
		sessionID, ArtifactRegistered, id).Scan(&payload)
	if errors.Is(err, sql.ErrNoRows) {
		return Artifact{}, ErrArtifactNotFound
	}
	if err != nil {
		return Artifact{}, err
	}
	return artifact, json.Unmarshal([]byte(payload), &artifact)
}
