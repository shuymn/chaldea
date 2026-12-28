package store

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func pictured(name string) PromptPart {
	return PromptPart{Attachment: &Attachment{ID: "id-" + strings.TrimSuffix(name, ".png"), Name: name, MimeType: "image/png", Size: 3, Width: 2, Height: 1}}
}

func TestAttachmentsKeepTheirPlace(t *testing.T) {
	parts := []PromptPart{written("a"), pictured("one.png"), pictured("two.png"), quoted("q"), written("b"), pictured("one.png")}
	prompt := NewPrompt(append([]PromptPart{written("")}, parts...)...)
	raw, err := json.Marshal(prompt)
	if err != nil {
		t.Fatal(err)
	}
	var decoded Prompt
	if err := json.Unmarshal(raw, &decoded); err != nil || !reflect.DeepEqual(decoded.Parts, parts) {
		t.Errorf("%s = %+v, %v", raw, decoded.Parts, err)
	}
	for _, ambiguous := range []string{
		`{"parts":[{"text":"a","attachment":{"id":"x"}}]}`,
		`{"parts":[{"quote":{"excerpt":"b"},"attachment":{"id":"x"}}]}`,
	} {
		if err := json.Unmarshal([]byte(ambiguous), new(Prompt)); err == nil {
			t.Errorf("%s was accepted", ambiguous)
		}
	}
	draft := parseDraft([]byte(`["see ",{"id":"chip","label":"one.png","attachment":{"id":"id-one","name":"one.png","mimeType":"image/png","size":3,"width":2,"height":1}}]`))
	if want := []PromptPart{written("see "), pictured("one.png")}; !reflect.DeepEqual(draft.Parts, want) {
		t.Errorf("draft = %+v", draft.Parts)
	}
}

func TestAttachmentsAreValidated(t *testing.T) {
	if err := NewPrompt(pictured("one.png")).Validate(); err != nil {
		t.Errorf("an image alone was rejected: %v", err)
	}
	for name, change := range map[string]func(*Attachment){
		"id": func(a *Attachment) { a.ID = "../x" }, "long id": func(a *Attachment) { a.ID = strings.Repeat("x", 129) },
		"name": func(a *Attachment) { a.Name = " " }, "type": func(a *Attachment) { a.MimeType = "" }, "size": func(a *Attachment) { a.Size = 0 },
		"width": func(a *Attachment) { a.Width = -1 }, "height": func(a *Attachment) { a.Height = -1 },
	} {
		part := pictured("one.png")
		change(part.Attachment)
		if NewPrompt(written("text"), part).Validate() == nil {
			t.Errorf("an invalid %s was accepted", name)
		}
	}
}

func TestAttachmentRenderings(t *testing.T) {
	document := PromptPart{Attachment: &Attachment{ID: "d", Name: "notes.pdf", MimeType: "application/pdf", Size: 1}}
	reference := "Quote 1 from source \"\" (source \"\", characters 0-0):\n> q\n\n"
	for _, tt := range []struct {
		parts          []PromptPart
		summary, agent string
		segments       []string
	}{
		{[]PromptPart{pictured("one.png")}, "one.png", "[Image: one.png (attachmentId: \"id-one\")]", []string{"<one.png>"}},
		{[]PromptPart{pictured("one.png"), quoted("q")}, "q", reference + "[Image: one.png (attachmentId: \"id-one\")][Quote 1]", []string{reference, "<one.png>", "[Quote 1]"}},
		{
			[]PromptPart{written(" See "), pictured("one.png"), written(" and "), quoted("q"), written(" "), document, written("\n")},
			"See [one.png] and “q” [notes.pdf]",
			reference + "See [Image: one.png (attachmentId: \"id-one\")] and [Quote 1] [Attachment: notes.pdf (attachmentId: \"d\")]",
			[]string{reference + "See ", "<one.png>", " and [Quote 1] ", "<notes.pdf>"},
		},
		{[]PromptPart{pictured("one.png"), written(" "), pictured("two.png"), written(" go ")}, "go", "[Image: one.png (attachmentId: \"id-one\")][Image: two.png (attachmentId: \"id-two\")] go", []string{"<one.png>", "<two.png>", " go"}},
	} {
		prompt := NewPrompt(tt.parts...)
		if got := prompt.Summary(); got != tt.summary {
			t.Errorf("summary = %q, want %q", got, tt.summary)
		}
		if got := prompt.AgentText(); got != tt.agent {
			t.Errorf("agent text = %q, want %q", got, tt.agent)
		}
		var segments []string
		for _, segment := range prompt.Segments() {
			if segment.Attachment != nil {
				segment.Text = "<" + segment.Attachment.Name + ">"
			}
			segments = append(segments, segment.Text)
		}
		if !reflect.DeepEqual(segments, tt.segments) {
			t.Errorf("segments = %q, want %q", segments, tt.segments)
		}
		for _, part := range tt.parts {
			if part.Attachment != nil && !strings.Contains(prompt.SearchText(), part.Attachment.Name) {
				t.Errorf("search text = %q", prompt.SearchText())
			}
		}
	}
}

func TestImageOnlyTurnsStayInHistory(t *testing.T) {
	s := open(t, nil)
	created := session("session-1")
	create(t, s, created)
	prompt := NewPrompt(pictured("diagram.png"))
	if err := s.Update(t.Context(), func(tx *Tx) error {
		return tx.Append(NewEvent{SessionID: created.ID, TurnID: "turn-1", Kind: UserMessage, SearchText: prompt.SearchText(), Payload: prompt})
	}); err != nil {
		t.Fatal(err)
	}
	preview, err := s.HandoffPreview(t.Context(), created.ID, HandoffBytes)
	if err != nil || preview.Turns != 1 || !strings.Contains(preview.Summary, "User:\n[Image: diagram.png (attachmentId: \"id-diagram\")]") {
		t.Errorf("preview = %+v, %v", preview, err)
	}
	if matches, err := s.SearchEvents(t.Context(), created.ID, "diagram", 10); err != nil || len(matches) != 1 {
		t.Errorf("matches = %+v, %v", matches, err)
	}
}
