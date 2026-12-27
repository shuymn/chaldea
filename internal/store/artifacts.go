package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
)

var ErrArtifactNotFound = errors.New("artifact not found")

type ArtifactKind string

const (
	ArtifactWidget   ArtifactKind = "widget"
	ArtifactMarkdown ArtifactKind = "markdown"
)

type Artifact struct {
	ID        string       `json:"artifactId"`
	SessionID string       `json:"sessionId"`
	Kind      ArtifactKind `json:"kind"`
	Title     string       `json:"title"`
	Path      string       `json:"path"`

	Revision int `json:"revision"`
}

const latestArtifacts = `
	SELECT session_id, payload_json FROM events WHERE seq IN (
		SELECT max(seq) FROM events WHERE kind = '` + string(ArtifactRegistered) + `'
		GROUP BY session_id, payload_json ->> '$.artifactId'
	)`

func (s *Store) Artifact(ctx context.Context, sessionID, id string) (Artifact, error) {
	artifacts, err := s.Artifacts(ctx, sessionID)
	if err != nil {
		return Artifact{}, err
	}
	index := slices.IndexFunc(artifacts, func(artifact Artifact) bool { return artifact.ID == id })
	if index < 0 {
		return Artifact{}, ErrArtifactNotFound
	}
	return artifacts[index], nil
}

func (s *Store) Artifacts(ctx context.Context, sessionID string) ([]Artifact, error) {
	return listArtifacts(ctx, s.reader, latestArtifacts+` AND session_id = ? ORDER BY seq DESC`, sessionID)
}

func listArtifacts(ctx context.Context, db querier, query string, arguments ...any) ([]Artifact, error) {
	rows, err := db.QueryContext(ctx, query, arguments...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	artifacts := []Artifact{}
	for rows.Next() {
		var sessionID, payload string
		if err := rows.Scan(&sessionID, &payload); err != nil {
			return nil, err
		}
		var artifact Artifact
		if err := json.Unmarshal([]byte(payload), &artifact); err != nil {
			return nil, err
		}
		artifact.SessionID = sessionID
		artifacts = append(artifacts, artifact)
	}
	return artifacts, rows.Err()
}
