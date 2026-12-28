package store

import (
	"context"
	"database/sql"
	"errors"
)

var ErrAttachmentNotFound = errors.New("attachment not found")

const recordedAttachment = `
	SELECT EXISTS (
		SELECT 1 FROM events, json_each(events.payload_json, '$.parts') AS part
		WHERE events.kind = '` + string(UserMessage) + `' AND part.value ->> '$.attachment.id' = ?)`

func (s *Store) CreateAttachment(ctx context.Context, attachment Attachment) error {
	return s.Update(ctx, func(t *Tx) error {
		_, err := t.tx.ExecContext(ctx, `
			INSERT INTO attachments (id, name, mime_type, size, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			attachment.ID, attachment.Name, attachment.MimeType, attachment.Size, attachment.Width, attachment.Height, t.now)
		return err
	})
}

func (s *Store) Attachment(ctx context.Context, id string) (Attachment, error) {
	if !ValidAttachmentID(id) {
		return Attachment{}, ErrAttachmentNotFound
	}
	attachment := Attachment{ID: id}
	err := s.reader.QueryRowContext(ctx, `SELECT name, mime_type, size, width, height FROM attachments WHERE id = ?`, id).
		Scan(&attachment.Name, &attachment.MimeType, &attachment.Size, &attachment.Width, &attachment.Height)
	if errors.Is(err, sql.ErrNoRows) {
		return Attachment{}, ErrAttachmentNotFound
	}
	if err != nil {
		return Attachment{}, err
	}
	return attachment, nil
}

func (s *Store) HasRecordedAttachment(ctx context.Context, id string) (bool, error) {
	if !ValidAttachmentID(id) {
		return false, nil
	}
	var recorded bool
	err := s.reader.QueryRowContext(ctx, recordedAttachment, id).Scan(&recorded)
	return recorded, err
}
