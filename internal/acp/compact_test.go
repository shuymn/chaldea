package acp

import (
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/store"
)

func TestASilentCompactionIsRecorded(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Antigravity)
	quoted := store.NewPrompt(store.PromptPart{Text: "/compact"}, store.PromptPart{Quote: &store.Quote{Excerpt: "x", EndOffset: 1}})
	attached := store.NewPrompt(store.PromptPart{Text: "/compact"}, f.attach("plan.png"))
	for name, tt := range map[string]struct {
		prompt store.Prompt
		want   string
	}{
		"bare":         {store.TextPrompt("/compact"), "turn"},
		"instructions": {store.TextPrompt(" /compact keep\nthe plan "), "turn"},
		"answered":     {store.TextPrompt("/compact reply"), ""},
		"announced":    {store.TextPrompt("/compact announce"), "native"},
		"quoted":       {quoted, ""},
		"attached":     {attached, ""},
		"another":      {store.TextPrompt("/compaction"), ""},
	} {
		if err := f.Prompt(t.Context(), name, f.id, tt.prompt); err != nil {
			t.Fatal(err)
		}
		var compactions []string
		for {
			event := f.next()
			if event.Kind == store.CompactionUpdated {
				var compaction struct {
					ID     string `json:"compactionId"`
					Status string `json:"status"`
				}
				decode(t, event, &compaction)
				if compaction.ID == "turn-"+event.TurnID {
					compaction.ID = "turn"
				}
				if compaction.Status != "completed" {
					t.Errorf("%s = %+v", name, compaction)
				}
				compactions = append(compactions, compaction.ID)
			}
			if event.Kind == store.TurnCompleted {
				break
			}
		}
		if len(compactions) > 1 || (len(compactions) == 1) != (tt.want != "") || len(compactions) == 1 && compactions[0] != tt.want {
			t.Errorf("%s compacted %q", name, compactions)
		}
	}
}
