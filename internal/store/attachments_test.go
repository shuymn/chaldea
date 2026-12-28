package store

import (
	"errors"
	"strings"
	"testing"
)

func TestAttachmentMetadataIsKept(t *testing.T) {
	s := open(t, nil)
	want := Attachment{ID: "id-one", Name: "one.png", MimeType: "image/png", Size: 3, Width: 2, Height: 1}
	if err := s.CreateAttachment(t.Context(), want); err != nil {
		t.Fatal(err)
	}
	if got, err := s.Attachment(t.Context(), want.ID); err != nil || got != want {
		t.Errorf("attachment = %+v, %v", got, err)
	}
	if err := s.CreateAttachment(t.Context(), want); err == nil {
		t.Error("an id was reused")
	}
	for _, id := range []string{"missing", "", "../id-one", "id-one.pending"} {
		if _, err := s.Attachment(t.Context(), id); !errors.Is(err, ErrAttachmentNotFound) {
			t.Errorf("%q: %v", id, err)
		}
	}
}

func TestIncompleteAttachmentMetadataIsRejected(t *testing.T) {
	s := open(t, nil)
	for name, change := range map[string]func(*Attachment){
		"id": func(a *Attachment) { a.ID = "" }, "name": func(a *Attachment) { a.Name = "" }, "type": func(a *Attachment) { a.MimeType = "" },
		"size": func(a *Attachment) { a.Size = -1 }, "width": func(a *Attachment) { a.Width = 0 }, "height": func(a *Attachment) { a.Height = 0 },
	} {
		attachment := *pictured("one.png").Attachment
		change(&attachment)
		if err := s.CreateAttachment(t.Context(), attachment); err == nil {
			t.Errorf("an invalid %s was accepted", name)
		}
	}
}

func TestOnlySentAttachmentsAreRecorded(t *testing.T) {
	s := open(t, nil)
	sent, second, unsent := pictured("sent.png"), pictured("second.png"), pictured("unsent.png")
	for _, part := range []PromptPart{sent, second, unsent} {
		if err := s.CreateAttachment(t.Context(), *part.Attachment); err != nil {
			t.Fatal(err)
		}
	}
	record(t, s,
		NewEvent{TurnID: "a", Kind: UserMessage, Payload: map[string]any{"text": "id-unsent"}},
		NewEvent{TurnID: "b", Kind: UserMessage, Payload: NewPrompt(written("id-unsent "), sent, quoted("id-unsent"), second)},
		NewEvent{TurnID: "b", Kind: AgentMessage, Payload: NewPrompt(unsent)})
	for id, want := range map[string]bool{"id-sent": true, "id-second": true, "id-unsent": false, "id-sen": false, "missing": false, "": false, "../id-sent": false} {
		if recorded, err := s.HasRecordedAttachment(t.Context(), id); err != nil || recorded != want {
			t.Errorf("%q = %t, %v", id, recorded, err)
		}
	}
	if plan := queryPlan(t, s, recordedAttachment, "id-sent"); !strings.Contains(plan, "events_of_messages") {
		t.Errorf("plan = %s", plan)
	}
}
