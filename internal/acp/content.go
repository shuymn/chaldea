package acp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/shuymn/chaldea/internal/store"
)

var (
	errImagesUnsupported     = errors.New("this agent does not accept images")
	errAttachmentsUnreadable = errors.New("attachments are not available")
)

type AttachmentSource interface {
	Open(ctx context.Context, id string) (store.Attachment, *os.File, error)
}

type contentBlock struct {
	Data     []byte `json:"data,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Text     string `json:"text,omitempty"`
	Type     string `json:"type"`
}

func textBlock(text string) contentBlock { return contentBlock{Type: "text", Text: text} }

func (l *link) contentOf(ctx context.Context, preface string, prompt store.Prompt) ([]contentBlock, error) {
	if prompt.HasAttachments() && !l.agent.capabilities.PromptCapabilities.Image {
		return nil, errImagesUnsupported
	}
	segments := prompt.Segments()
	var content []contentBlock
	if preface != "" && (len(segments) == 0 || segments[0].Attachment != nil) {
		content = append(content, textBlock(preface))
	} else if preface != "" {
		segments[0].Text = preface + segments[0].Text
	}
	for _, segment := range segments {
		if segment.Attachment == nil {
			content = append(content, textBlock(segment.Text))
			continue
		}
		image, err := l.conversation.manager.imageBlock(ctx, *segment.Attachment)
		if err != nil {
			return nil, err
		}
		content = append(content, image)
	}
	return content, nil
}

func (m *Manager) imageBlock(ctx context.Context, attachment store.Attachment) (contentBlock, error) {
	if m.Attachments == nil {
		return contentBlock{}, errAttachmentsUnreadable
	}
	stored, data, err := m.attachmentContent(ctx, attachment.ID)
	if err != nil {
		return contentBlock{}, fmt.Errorf("image %q could not be read: %w", attachment.Name, err)
	}
	return contentBlock{Type: "image", MimeType: stored.MimeType, Data: data}, nil
}

func (m *Manager) ReadAttachment(ctx context.Context, id string) (store.Attachment, []byte, error) {
	if m.Attachments == nil {
		return store.Attachment{}, nil, errAttachmentsUnreadable
	}
	recorded, err := m.Store.HasRecordedAttachment(ctx, id)
	if err != nil {
		return store.Attachment{}, nil, err
	}
	if !recorded {
		return store.Attachment{}, nil, store.ErrAttachmentNotFound
	}
	return m.attachmentContent(ctx, id)
}

func (m *Manager) attachmentContent(ctx context.Context, id string) (store.Attachment, []byte, error) {
	attachment, file, err := m.Attachments.Open(ctx, id)
	if err != nil {
		return store.Attachment{}, nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		return store.Attachment{}, nil, err
	}
	return attachment, data, nil
}
