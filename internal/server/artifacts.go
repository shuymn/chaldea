package server

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/shuymn/chaldea/internal/store"
)

type artifactPayload struct {
	SessionID string             `json:"sessionId"`
	TurnID    string             `json:"turnId"`
	Kind      store.ArtifactKind `json:"kind"`
	Title     string             `json:"title"`
	Path      string             `json:"path"`
	Content   *string            `json:"content"`
}

func (d *Dispatcher) snapshotPath(artifact store.Artifact) (string, error) {
	switch artifact.Kind {
	case store.ArtifactWidget:
		return filepath.Join(d.Runner.DataDir, "widgets", artifact.ID+".html"), nil
	case store.ArtifactMarkdown:
		return filepath.Join(d.Runner.DataDir, "artifacts", artifact.ID+".md"), nil
	default:
		return "", fmt.Errorf("%w: unknown artifact kind %q", ErrInvalidCommand, artifact.Kind)
	}
}

func (d *Dispatcher) registerArtifact(ctx context.Context, requestID string, p artifactPayload) error {
	if applied, err := d.Store.Applied(ctx, requestID); err != nil || applied {
		return err
	}
	_, err := d.snapshotArtifact(ctx, requestID, p)
	return err
}

func (d *Dispatcher) RegisterArtifact(ctx context.Context, sessionID string, artifact store.Artifact, content *string) (store.Artifact, error) {
	return d.snapshotArtifact(ctx, rand.Text(), artifactPayload{
		SessionID: sessionID, Kind: artifact.Kind, Title: artifact.Title, Path: artifact.Path, Content: content,
	})
}

func (d *Dispatcher) snapshotArtifact(ctx context.Context, requestID string, p artifactPayload) (store.Artifact, error) {
	session, err := d.Store.Session(ctx, p.SessionID)
	if err != nil {
		return store.Artifact{}, err
	}
	artifact := store.Artifact{ID: rand.Text(), Kind: p.Kind, Title: strings.TrimSpace(p.Title), Path: p.Path}
	if artifact.Title == "" {
		return store.Artifact{}, fmt.Errorf("%w: title is required", ErrInvalidCommand)
	}
	snapshot, err := d.snapshotPath(artifact)
	if err != nil {
		return store.Artifact{}, err
	}
	if p.Path != "" && !filepath.IsAbs(p.Path) {
		artifact.Path = filepath.Join(session.Cwd, p.Path)
	}
	content, err := d.artifactContent(ctx, session, artifact.Path, p.Content)
	if err != nil {
		return store.Artifact{}, err
	}
	artifact.Path = cmp.Or(artifact.Path, snapshot)
	if err := os.MkdirAll(filepath.Dir(snapshot), 0o700); err != nil {
		return store.Artifact{}, err
	}
	if err := os.WriteFile(snapshot, content, 0o600); err != nil {
		return store.Artifact{}, err
	}
	applied, err := d.Manager.RegisterArtifact(ctx, requestID, p.SessionID, p.TurnID, artifact)
	if err != nil || !applied {
		return store.Artifact{}, errors.Join(err, os.Remove(snapshot))
	}
	return artifact, nil
}

func (d *Dispatcher) artifactContent(ctx context.Context, session store.Session, path string, inline *string) ([]byte, error) {
	if inline != nil {
		return []byte(*inline), nil
	}
	if path == "" {
		return nil, fmt.Errorf("%w: path or content is required", ErrInvalidCommand)
	}
	host, err := d.Runner.Host(ctx, session.Host)
	if err != nil {
		return nil, err
	}
	content, err := host.ReadFile(ctx, path)
	if err == nil && !utf8.Valid(content) {
		err = fmt.Errorf("%w: an artifact must be UTF-8 text", ErrInvalidCommand)
	}
	return content, err
}

type artifactContent struct {
	store.Artifact
	Content string `json:"content"`
}

func (d *Dispatcher) readArtifact(ctx context.Context, sessionID, id string) (artifactContent, error) {
	artifact, err := d.Store.Artifact(ctx, sessionID, id)
	if err != nil {
		return artifactContent{}, err
	}
	snapshot, err := d.snapshotPath(artifact)
	if err != nil {
		return artifactContent{}, err
	}
	content, err := os.ReadFile(snapshot)
	return artifactContent{Artifact: artifact, Content: string(content)}, err
}
