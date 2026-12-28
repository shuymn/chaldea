package attachments

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/shuymn/chaldea/internal/store"
)

const (
	MaxBytes = 10 << 20

	unnamedImage = "image"
)

var (
	ErrTooLarge = fmt.Errorf("an attachment must not exceed %d MiB", MaxBytes>>20)
	ErrInvalid  = errors.New("an attachment must be a valid PNG, JPEG, GIF, or WebP image")
)

type Metadata interface {
	CreateAttachment(ctx context.Context, attachment store.Attachment) error
	Attachment(ctx context.Context, id string) (store.Attachment, error)
}

type Library struct {
	dir      string
	metadata Metadata
}

func New(dir string, metadata Metadata) *Library {
	return &Library{dir: dir, metadata: metadata}
}

func (l *Library) Save(ctx context.Context, name string, content []byte) (store.Attachment, error) {
	if len(content) > MaxBytes {
		return store.Attachment{}, ErrTooLarge
	}
	mimeType, config, err := identify(content)
	if err != nil {
		return store.Attachment{}, err
	}
	attachment := store.Attachment{
		ID: rand.Text(), Name: sanitized(name), MimeType: mimeType, Size: int64(len(content)),
		Width: config.Width, Height: config.Height,
	}
	if err := os.MkdirAll(l.dir, 0o700); err != nil {
		return store.Attachment{}, err
	}
	path := l.path(attachment.ID)
	if err := writeAtomically(path, content); err != nil {
		return store.Attachment{}, err
	}
	if err := l.metadata.CreateAttachment(ctx, attachment); err != nil {
		return store.Attachment{}, errors.Join(err, os.Remove(path))
	}
	return attachment, nil
}

func (l *Library) Open(ctx context.Context, id string) (store.Attachment, *os.File, error) {
	attachment, err := l.metadata.Attachment(ctx, id)
	if err != nil {
		return store.Attachment{}, nil, err
	}
	file, err := os.Open(l.path(attachment.ID))
	if errors.Is(err, fs.ErrNotExist) {
		return store.Attachment{}, nil, store.ErrAttachmentNotFound
	}
	if err != nil {
		return store.Attachment{}, nil, err
	}
	return attachment, file, nil
}

func (l *Library) path(id string) string { return filepath.Join(l.dir, id) }

func sanitized(name string) string {
	name = name[strings.LastIndexAny(name, `/\`)+1:]
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, strings.ToValidUTF8(name, ""))
	return cmp.Or(strings.TrimSpace(name), unnamedImage)
}

func writeAtomically(path string, content []byte) error {
	pending := path + ".pending"
	if err := os.WriteFile(pending, content, 0o600); err != nil {
		return errors.Join(err, os.RemoveAll(pending))
	}
	if err := os.Rename(pending, path); err != nil {
		return errors.Join(err, os.Remove(pending))
	}
	return nil
}
