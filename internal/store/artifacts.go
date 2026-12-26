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

	Revision int `json:"revision"`
}

func (s *Store) Artifact(ctx context.Context, sessionID, id string) (Artifact, error) {
	var artifact Artifact
	var payload string
	err := s.reader.QueryRowContext(ctx, `
		SELECT payload_json FROM events WHERE session_id = ? AND kind = ? AND payload_json ->> '$.artifactId' = ?
		ORDER BY seq DESC LIMIT 1`,
		sessionID, ArtifactRegistered, id).Scan(&payload)
	if errors.Is(err, sql.ErrNoRows) {
		return Artifact{}, ErrArtifactNotFound
	}
	if err != nil {
		return Artifact{}, err
	}
	return artifact, json.Unmarshal([]byte(payload), &artifact)
}

func (s *Store) Artifacts(ctx context.Context, sessionID string) ([]Artifact, error) {
	rows, err := s.reader.QueryContext(ctx, `
		SELECT payload_json FROM events WHERE seq IN (
			SELECT max(seq) FROM events WHERE session_id = ? AND kind = ? GROUP BY payload_json ->> '$.artifactId'
		) ORDER BY seq DESC`, sessionID, ArtifactRegistered)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var artifacts []Artifact
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			return nil, err
		}
		var artifact Artifact
		if err := json.Unmarshal([]byte(payload), &artifact); err != nil {
			return nil, err
		}
		artifacts = append(artifacts, artifact)
	}
	return artifacts, rows.Err()
}
