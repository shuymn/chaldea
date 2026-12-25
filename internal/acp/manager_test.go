package acp

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/store"
)

func TestMain(m *testing.M) { acptest.Main(m) }

func TestStubbornAgentIsStoppedAfterCancel(t *testing.T) {
	dataDir := t.TempDir()
	journal := filepath.Join(dataDir, "journal")
	events := make(chan store.Event, 64)
	st, err := store.Open(t.Context(), dataDir, func(committed []store.Event) {
		for _, event := range committed {
			events <- event
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	manager, err := NewManager(t.Context(), Options{
		Store:   st,
		Targets: map[string]config.Target{"example": acptest.Target(t, journal, acptest.LoadUnsupported)},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()
	manager.cancelGrace = time.Millisecond
	until := func(kind store.Kind) store.Event {
		t.Helper()
		for {
			select {
			case event := <-events:
				if event.Kind == kind {
					return event
				}
			case <-time.After(30 * time.Second):
				t.Fatalf("no %s", kind)
			}
		}
	}

	if err := manager.Create(t.Context(), "create", NewSession{Kind: store.KindMain, Target: "example", Cwd: dataDir}); err != nil {
		t.Fatal(err)
	}
	id := until(store.SessionCreated).SessionID
	var opened struct {
		Session store.Session `json:"session"`
	}
	if err := json.Unmarshal(until(store.SessionUpdated).Payload, &opened); err != nil {
		t.Fatal(err)
	}
	if err := manager.Prompt(t.Context(), "prompt", id, "ignore cancel"); err != nil {
		t.Fatal(err)
	}
	if err := manager.Prompt(t.Context(), "second", id, "hello"); !errors.Is(err, ErrBusy) {
		t.Errorf("concurrent prompt: %v", err)
	}
	if err := manager.Cancel(t.Context(), "cancel", id); err != nil {
		t.Fatal(err)
	}
	if completed := until(store.TurnCompleted); !strings.Contains(string(completed.Payload), `"stopReason":"cancelled"`) {
		t.Errorf("completed = %s", completed.Payload)
	}

	var pid int
	if _, err := fmt.Sscanf(opened.Session.ACPSessionID, "agent-session-%d", &pid); err != nil {
		t.Fatal(err)
	}
	manager.Close()
	if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Errorf("agent %d still runs: %v", pid, err)
	}
	initialize := acptest.Journal(t, journal)[0]
	want := `{"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"session":{"configOptions":{"boolean":{}}},"terminal":false},"clientInfo":{"name":"chaldea","version":"0.1.0"},"protocolVersion":1}`
	if string(initialize.Params) != want {
		t.Errorf("initialize = %s", initialize.Params)
	}
}
