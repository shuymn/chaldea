package acp

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/store"
)

func picture(t *testing.T) []byte {
	t.Helper()
	var content bytes.Buffer
	if err := png.Encode(&content, image.NewGray(image.Rect(0, 0, 3, 2))); err != nil {
		t.Fatal(err)
	}
	return content.Bytes()
}

func (f *fixture) attach(name string) store.PromptPart {
	f.t.Helper()
	attachment, err := f.library.Save(f.t.Context(), name, picture(f.t))
	if err != nil {
		f.t.Fatal(err)
	}
	attachment.MimeType = "image/claimed"
	return store.PromptPart{Attachment: &attachment}
}

func (f *fixture) contents(method string) [][]string {
	f.t.Helper()
	var sent [][]string
	for _, m := range acptest.Journal(f.t, f.journal) {
		if m.Method != method {
			continue
		}
		var params struct {
			Prompt []struct {
				Type     string  `json:"type"`
				Text     *string `json:"text"`
				MimeType string  `json:"mimeType"`
				Data     []byte  `json:"data"`
			} `json:"prompt"`
		}
		if err := json.Unmarshal(m.Params, &params); err != nil {
			f.t.Fatal(err)
		}
		var blocks []string
		for _, block := range params.Prompt {
			switch {
			case block.Type == "text" && block.Text != nil && *block.Text != "" && block.Data == nil:
				blocks = append(blocks, *block.Text)
			case block.Type == "image" && block.Text == nil && bytes.Equal(block.Data, picture(f.t)):
				blocks = append(blocks, "<"+block.MimeType+">")
			default:
				f.t.Errorf("malformed block %+v", block)
			}
		}
		sent = append(sent, blocks)
	}
	return sent
}

func (f *fixture) send(requestID string, parts ...store.PromptPart) {
	f.t.Helper()
	if err := f.Prompt(f.t.Context(), requestID, f.id, store.NewPrompt(parts...)); err != nil {
		f.t.Fatal(err)
	}
}

func TestImagesReachTheAgentInOrder(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Claude)
	one, two := f.attach("one.png"), f.attach("two.png")
	f.send("alone", one)
	f.until(store.TurnCompleted)
	quote := store.PromptPart{Quote: &store.Quote{Kind: "message", Title: "Plan", Excerpt: "x", EndOffset: 1}}
	f.send("mixed", store.PromptPart{Text: "Compare "}, one, store.PromptPart{Text: " with "}, quote, two)
	f.until(store.TurnCompleted)

	sent := f.contents("session/prompt")
	if len(sent) != 2 || !slices.Equal(sent[0], []string{"<image/png>"}) {
		t.Fatalf("sent = %q", sent)
	}
	mixed := sent[1]
	if !strings.HasPrefix(mixed[0], "Quote 1 from message") || !strings.HasSuffix(mixed[0], "\n\nCompare ") ||
		!slices.Equal(mixed[1:], []string{"<image/png>", " with [Quote 1]", "<image/png>"}) {
		t.Errorf("mixed = %q", mixed)
	}
	session, err := f.Store.Session(t.Context(), f.id)
	if err != nil || session.Title != "one.png" {
		t.Errorf("title = %q, %v", session.Title, err)
	}
	transcript, err := f.Transcript(t.Context(), f.id, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if text, err := transcript.Text(); err != nil || !strings.Contains(text, `[Image: one.png (attachmentId: "`+one.Attachment.ID+`")]`) {
		t.Errorf("transcript = %q, %v", text, err)
	}
}

func TestSteeredImagesReachTheAgentInOrder(t *testing.T) {
	for profile, method := range map[string]string{acptest.Claude: steeringMethod, acptest.Antigravity: "session/prompt"} {
		t.Run(profile, func(t *testing.T) {
			f := openSession(t, time.Hour, acptest.ProfileEnv, profile)
			f.prompt("prompt", "steerable")
			f.untilStreamed()
			steered := store.NewPrompt(store.PromptPart{Text: "look "}, f.attach("one.png"), store.PromptPart{Text: " here"})
			if err := f.Steer(t.Context(), "steer", f.id, "", steered); err != nil {
				t.Fatal(err)
			}
			f.until(store.TurnCompleted)
			sent := f.contents(method)
			if last := sent[len(sent)-1]; !slices.Equal(last, []string{"look ", "<image/png>", " here"}) {
				t.Errorf("sent = %q", sent)
			}
		})
	}
}

func TestABriefingPrecedesAnImage(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Claude)
	f.prompt("first", "hello")
	f.until(store.TurnCompleted)
	if err := f.HandOff(t.Context(), "handoff", f.id, store.NewPrompt(f.attach("one.png"))); err != nil {
		t.Fatal(err)
	}
	f.until(store.TurnCompleted)
	sent := f.contents("session/prompt")
	last := sent[len(sent)-1]
	if len(last) != 2 || !strings.Contains(last[0], "The user's new message follows.") || last[1] != "<image/png>" {
		t.Errorf("sent = %q", last)
	}
}

func TestUndeliverableImagesFailTheirTurnOnly(t *testing.T) {
	unsupported := openSession(t, time.Hour, acptest.MinimalEnv, "1")
	poisoned := openSession(t, time.Hour, acptest.MinimalEnv, "1")
	missing := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Claude)
	unavailable := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Claude)
	unavailable.Attachments = nil
	keptImage := missing.attach("kept.png")
	gone := store.PromptPart{Attachment: &store.Attachment{ID: "gone", Name: "gone.png", MimeType: "image/png", Size: 1}}
	for name, tt := range map[string]struct {
		f       *fixture
		carried store.Prompt
		part    store.PromptPart
		want    string
		after   []string
	}{
		"unsupported":    {unsupported, store.TextPrompt("carried"), unsupported.attach("one.png"), errImagesUnsupported.Error(), []string{"carried\n\nhello"}},
		"poisoned carry": {poisoned, store.NewPrompt(poisoned.attach("one.png")), store.PromptPart{Text: "now"}, errImagesUnsupported.Error(), []string{"hello"}},
		"missing":        {missing, store.NewPrompt(keptImage), gone, "gone.png", []string{"<image/png>", "\n\nhello"}},
		"unavailable":    {unavailable, store.TextPrompt("carried"), unavailable.attach("one.png"), errAttachmentsUnreadable.Error(), []string{"carried\n\nhello"}},
	} {
		t.Run(name, func(t *testing.T) {
			tt.f.conversation(tt.f.id).undelivered = tt.carried
			tt.f.send("image", store.PromptPart{Text: "see "}, tt.part)
			if failed := tt.f.until(store.TurnFailed); !strings.Contains(string(failed.Payload), tt.want) {
				t.Errorf("failed = %s", failed.Payload)
			}
			if sent := tt.f.contents("session/prompt"); len(sent) != 0 {
				t.Errorf("sent = %q", sent)
			}
			tt.f.prompt("text", "hello")
			tt.f.until(store.TurnCompleted)
			if sent := tt.f.contents("session/prompt"); len(sent) != 1 || !slices.Equal(sent[0], tt.after) {
				t.Errorf("sent = %q", sent)
			}
		})
	}
}
