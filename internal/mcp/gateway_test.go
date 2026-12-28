package mcp

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"maps"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp"
	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/attachments"
	"github.com/shuymn/chaldea/internal/config"
	"github.com/shuymn/chaldea/internal/hostrunner"
	"github.com/shuymn/chaldea/internal/store"
)

const waitTimeout = 30 * time.Second

func TestMain(m *testing.M) { acptest.Main(m) }

type fixture struct {
	*Gateway
	t       *testing.T
	store   *store.Store
	manager *acp.Manager
	library *attachments.Library
	token   string
}

func open(t *testing.T, env ...string) *fixture {
	t.Helper()
	dataDir := t.TempDir()
	target := acptest.Target(t, filepath.Join(dataDir, "journal"), acptest.LoadUnsupported)
	for i := 0; i < len(env); i += 2 {
		target.Env[env[i]] = env[i+1]
	}
	st, err := store.Open(t.Context(), dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	gateway, err := Listen()
	if err != nil {
		t.Fatal(err)
	}
	library := attachments.New(filepath.Join(dataDir, "attachments"), st)
	manager, err := acp.NewManager(t.Context(), acp.Options{
		Store: st, Attachments: library, Runner: hostrunner.New(hostrunner.Options{DataDir: dataDir}), Tools: gateway,
		Targets: map[string]config.Target{
			"example": target,
			"remote":  {Command: "agent", Hosts: []string{"devbox"}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	served := make(chan error, 1)
	go func() {
		served <- gateway.Serve(Backend{Store: st, Manager: manager, RegisterArtifact: func(_ context.Context, sessionID string, artifact store.Artifact, content *string) (store.Artifact, error) {
			if content == nil {
				return store.Artifact{}, errors.New("path or content is required")
			}
			artifact.ID = sessionID + "/" + *content
			return artifact, nil
		}})
	}()
	t.Cleanup(func() {
		manager.Close()
		if err := errors.Join(gateway.Close(), <-served, st.Close()); err != nil {
			t.Error(err)
		}
	})
	f := &fixture{Gateway: gateway, t: t, store: st, manager: manager, library: library}
	if err := manager.Create(t.Context(), "create", acp.NewSession{ID: "main-1", Kind: store.KindMain, Title: "Main", Target: "example", Cwd: dataDir, Branch: "topic"}); err != nil {
		t.Fatal(err)
	}
	f.token = gateway.Register("main-1")
	return f
}

func (f *fixture) send(ctx context.Context, method, token, accept, body string) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, method, fmt.Sprintf("http://127.0.0.1:%d/mcp", f.Port()), strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	request.Header.Set("Accept", accept)
	return http.DefaultClient.Do(request)
}

func (f *fixture) post(body string) (int, string) {
	f.t.Helper()
	response, err := f.send(f.t.Context(), http.MethodPost, f.token, "application/json", body)
	if err != nil {
		f.t.Fatal(err)
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil {
		f.t.Fatal(err)
	}
	return response.StatusCode, strings.TrimSpace(string(content))
}

func call(name, arguments string) string {
	return `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"` + name + `","arguments":` + arguments + `}}`
}

type called struct {
	Result struct {
		Content []contentBlock `json:"content"`
		IsError bool           `json:"isError"`
	} `json:"result"`
}

func (f *fixture) call(name, arguments string, result any) (failure string) {
	f.t.Helper()
	status, body := f.post(call(name, arguments))
	var answer called
	if err := json.Unmarshal([]byte(body), &answer); err != nil || status != http.StatusOK || len(answer.Result.Content) != 1 {
		f.t.Fatalf("%s = %d %s", name, status, body)
	}
	text := answer.Result.Content[0].Text
	if answer.Result.IsError {
		return text
	}
	if err := json.Unmarshal([]byte(text), result); err != nil {
		f.t.Fatal(err)
	}
	return ""
}

func (f *fixture) eventually(what string, done func() bool) {
	f.t.Helper()
	for deadline := time.Now().Add(waitTimeout); !done(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			f.t.Fatalf("%s did not happen", what)
		}
	}
}

func (f *fixture) child(title string) (found store.Session) {
	f.t.Helper()
	f.eventually("starting "+title, func() bool {
		sessions, err := f.store.Sessions(f.t.Context())
		if err != nil {
			f.t.Fatal(err)
		}
		for _, session := range sessions {
			if session.Title == title && session.Status == store.StatusWorking {
				found = session
			}
		}
		return found.ID != ""
	})
	return found
}

func TestOnlyRegisteredCallersAreServed(t *testing.T) {
	f := open(t)
	const ping = `{"jsonrpc":"2.0","id":1,"method":"ping"}`
	revoked := f.Register("main-1")
	f.Revoke(revoked)
	for name, tt := range map[string]struct {
		method, token string
		status        int
	}{
		"registered": {http.MethodPost, f.token, 200},
		"missing":    {http.MethodPost, "", 401},
		"unknown":    {http.MethodPost, f.token + "x", 401},
		"revoked":    {http.MethodPost, revoked, 401},
		"get":        {http.MethodGet, f.token, 405},
		"delete":     {http.MethodDelete, f.token, 405},
	} {
		response, err := f.send(t.Context(), tt.method, tt.token, "", ping)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != tt.status {
			t.Errorf("%s = %d", name, response.StatusCode)
		}
	}
	if address := f.listener.Addr().String(); !strings.HasPrefix(address, "127.0.0.1:") {
		t.Errorf("the gateway listens on %s", address)
	}
}

func TestProtocolMessages(t *testing.T) {
	f := open(t)
	for _, tt := range []struct {
		body   string
		status int
		want   string
	}{
		{`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`, 200, `"protocolVersion":"2025-06-18"`},
		{`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2099-01-01"}}`, 200, `"protocolVersion":"2025-03-26"`},
		{`{"jsonrpc":"2.0","id":"a","method":"initialize"}`, 200, `{"jsonrpc":"2.0","id":"a","result":{"capabilities":{"tools":{}},"protocolVersion":"2025-03-26","serverInfo":{"name":"chaldea","version":"` + config.Version + `"}}}`},
		{`{"jsonrpc":"2.0","id":1,"method":"ping"}`, 200, `{"jsonrpc":"2.0","id":1,"result":{}}`},
		{`{"jsonrpc":"2.0","method":"notifications/initialized"}`, 202, ""},
		{`{"jsonrpc":"2.0","id":1,"method":"resources/list"}`, 200, `"code":-32601`},
		{call("question", `{}`), 200, `"code":-32602`},
		{`[]`, 400, `"code":-32600`},
		{`{`, 400, `"code":-32700`},
	} {
		if status, body := f.post(tt.body); status != tt.status || !strings.Contains(body, tt.want) {
			t.Errorf("%s = %d %s", tt.body, status, body)
		}
	}
	_, body := f.post(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	var listed struct {
		Result struct {
			Tools []struct {
				Name        string          `json:"name"`
				Meta        map[string]bool `json:"_meta"`
				InputSchema struct {
					Properties map[string]struct {
						Type  string         `json:"type"`
						Enum  []string       `json:"enum"`
						Items map[string]any `json:"items"`
					} `json:"properties"`
					Required []string `json:"required"`
				} `json:"inputSchema"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(body), &listed); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tool := range listed.Result.Tools {
		names = append(names, tool.Name)
		if !tool.Meta["antigravity/alwaysLoad"] {
			t.Errorf("%s is not always loaded", tool.Name)
		}
	}
	if want := []string{"history_search", "history_read", "attachment_read", "subagent_spawn", "session_create", "artifact_upsert"}; !slices.Equal(names, want) {
		t.Errorf("tools = %q", names)
	}
	spawn := listed.Result.Tools[3].InputSchema.Properties
	if !slices.Equal(spawn["target"].Enum, []string{"example"}) || spawn["model"].Type != "string" || spawn["effort"].Type != "string" {
		t.Errorf("subagent_spawn takes %+v", spawn)
	}
	create := listed.Result.Tools[4].InputSchema
	if names := slices.Sorted(maps.Keys(create.Properties)); len(create.Required) != 0 || !slices.Equal(names, []string{
		"additionalDirectories", "effort", "handoff", "mode", "model", "newWorktree", "prompt", "repository", "target", "title", "worktree",
	}) {
		t.Errorf("session_create takes %q and requires %q", names, create.Required)
	}
	if directories := create.Properties["additionalDirectories"]; !slices.Equal(create.Properties["target"].Enum, []string{"example"}) || directories.Type != "array" || directories.Items["type"] != "string" {
		t.Errorf("session_create takes %+v", create.Properties)
	}
	if err := f.store.Update(t.Context(), func(tx *store.Tx) error {
		_, err := tx.CreateSession(store.Session{ID: "on-devbox", Kind: store.KindMain, Host: "devbox", Target: "remote", Status: store.StatusIdle, Lifecycle: store.LifecycleActive, Config: json.RawMessage(`{}`)})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	f.token = f.Register("on-devbox")
	if _, body := f.post(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); !strings.Contains(body, `"enum":["example","remote"]`) {
		t.Errorf("tools on another host = %s", body)
	}
}

func TestToolsServeTheCallingSession(t *testing.T) {
	f := open(t)
	var spawned acp.Subagent
	if failure := f.call("subagent_spawn", `{"prompt":"remember the walrus","title":"Child"}`, &spawned); failure != "" || spawned.Reply != "echo: remember the walrus" || spawned.Status != store.StatusIdle {
		t.Fatalf("spawned = %+v, %s", spawned, failure)
	}
	child, err := f.store.Session(t.Context(), spawned.SessionID)
	if err != nil || child.ParentID != "main-1" || child.Kind != store.KindSubagent || child.Branch != "topic" || child.Target != "example" || child.Title != "Child" {
		t.Errorf("child = %+v, %v", child, err)
	}

	var found struct {
		Matches  []store.EventMatch `json:"matches"`
		Sessions []foundSession     `json:"sessions"`
	}
	if f.call("history_search", `{"query":"walrus"}`, &found); len(found.Matches) != 0 {
		t.Errorf("another session was searched: %+v", found)
	}
	if f.call("history_search", `{"query":"walrus","sessionId":"`+child.ID+`","limit":1}`, &found); len(found.Matches) != 1 {
		t.Errorf("found = %+v", found)
	}
	if f.call("history_search", `{"query":"walrus","allSessions":true}`, &found); len(found.Sessions) != 1 || found.Sessions[0].SessionID != child.ID {
		t.Errorf("found = %+v", found)
	}
	var read struct {
		Transcript string `json:"transcript"`
		HasEarlier bool   `json:"hasEarlier"`
	}
	if f.call("history_read", `{"sessionId":"`+child.ID+`"}`, &read); read.Transcript != "User:\nremember the walrus\n\nAssistant:\necho: remember the walrus" || read.HasEarlier {
		t.Errorf("read = %+v", read)
	}
	if f.call("history_read", `{}`, &read); read.Transcript != "" {
		t.Errorf("read = %+v", read)
	}
	var artifact store.Artifact
	if f.call("artifact_upsert", `{"kind":"markdown","title":"Notes","content":"text"}`, &artifact); artifact.ID != "main-1/text" {
		t.Errorf("artifact = %+v", artifact)
	}
	for name, arguments := range map[string]string{
		"history_read":    `{"sessionId":"missing"}`,
		"history_search":  `{"query":1}`,
		"subagent_spawn":  `{"prompt":"x","model":"large","effort":"persistent"}`,
		"artifact_upsert": `{"kind":"image","title":"x","content":"x"}`,
	} {
		if failure := f.call(name, arguments, nil); failure == "" {
			t.Errorf("%s %s succeeded", name, arguments)
		}
	}
	if failure := f.call("subagent_spawn", `{"prompt":"x","target":"remote"}`, nil); !strings.HasSuffix(failure, "enabled targets: example") {
		t.Errorf("a target of another host = %s", failure)
	}
	if failure := f.call("subagent_spawn", `{"prompt":"hello","model":"large","effort":"high"}`, &spawned); failure != "" {
		t.Error(failure)
	} else if child, err := f.store.Session(t.Context(), spawned.SessionID); err != nil || !strings.Contains(string(child.Config), `"selections":{"effort":"high","model":"large"}`) {
		t.Errorf("child = %s, %v", child.Config, err)
	}
	if f.call("subagent_spawn", `{"prompt":"wait","wait":false}`, &spawned); spawned.Status != store.StatusWorking || spawned.SessionID == "" {
		t.Errorf("spawned = %+v", spawned)
	}
}

func git(t *testing.T, directory string, arguments ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", directory, "-c", "user.name=Operator", "-c", "user.email=operator@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"}, arguments...)...)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", arguments, err, output)
	}
}

func (f *fixture) createFrom(sessionID, arguments string) (created acp.CreatedSession, failure string) {
	f.t.Helper()
	f.token = f.Register(sessionID)
	failure = f.call("session_create", arguments, &created)
	return created, failure
}

func (f *fixture) answered(sessionID, reply string) {
	f.t.Helper()
	f.eventually("answering "+reply, func() bool {
		session, err := f.store.Session(f.t.Context(), sessionID)
		if err != nil {
			f.t.Fatal(err)
		}
		transcript, err := f.manager.Transcript(f.t.Context(), sessionID, 0, 1)
		if err != nil {
			f.t.Fatal(err)
		}
		text, err := transcript.Text()
		return err == nil && session.Status == store.StatusIdle && strings.HasSuffix(text, reply)
	})
}

func TestSessionsAreCreatedByTheCallingSession(t *testing.T) {
	f := open(t)
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	main, linked := filepath.Join(root, "demo-app"), filepath.Join(root, "linked")
	if err := os.Mkdir(main, 0o700); err != nil {
		t.Fatal(err)
	}
	git(t, main, "init", "--initial-branch=main")
	git(t, main, "commit", "--allow-empty", "--message=initial")
	git(t, main, "worktree", "add", "-b", "topic", linked)
	for id, cwd := range map[string]string{"in-main": main, "in-linked": linked} {
		if err := f.manager.Create(t.Context(), id, acp.NewSession{ID: id, Kind: store.KindMain, Target: "example", Cwd: cwd, ModeID: "ask"}); err != nil {
			t.Fatal(err)
		}
		created, failure := f.createFrom(id, `{"prompt":"remember the walrus","title":"Topic","newWorktree":true}`)
		if failure != "" {
			t.Fatal(failure)
		}
		session, err := f.store.Session(t.Context(), created.SessionID)
		if err != nil || session.Kind != store.KindMain || session.ParentID != "" || session.Title != "Topic" || !strings.HasPrefix(filepath.Base(session.Cwd), "demo-app-") || session.Cwd != created.Cwd || session.Branch != created.Branch {
			t.Errorf("session = %+v, %v", session, err)
		}
		if created.Link != "chaldea://sessions/"+created.SessionID || created.Status != store.StatusWorking || created.Target != "example" || !strings.HasPrefix(created.Branch, "chaldea/") {
			t.Errorf("created = %+v", created)
		}
		f.answered(created.SessionID, "echo: remember the walrus")

		if hop, failure := f.createFrom(created.SessionID, `{}`); !strings.Contains(failure, "started by an agent") {
			t.Errorf("the second hop = %+v, %s", hop, failure)
		}
		if err := f.manager.Prompt(t.Context(), "human "+id, created.SessionID, store.TextPrompt("hello")); err != nil {
			t.Fatal(err)
		}
		if hop, failure := f.createFrom(created.SessionID, `{}`); failure != "" || hop.Status != store.StatusIdle || hop.Cwd != created.Cwd {
			t.Errorf("after a human turn = %+v, %s", hop, failure)
		}
	}
}

func TestCreatedSessionsReceiveTheContextOfTheirCaller(t *testing.T) {
	f := open(t, acptest.ProfileEnv, acptest.Claude)
	if err := f.manager.Prompt(t.Context(), "prompt", "main-1", store.TextPrompt("remember the walrus")); err != nil {
		t.Fatal(err)
	}
	f.answered("main-1", "echo: remember the walrus")
	for arguments, handed := range map[string]bool{`{"prompt":"what animal?","handoff":true}`: true, `{"prompt":"what animal?"}`: false} {
		created, failure := f.createFrom("main-1", arguments)
		if failure != "" {
			t.Fatal(failure)
		}
		f.answered(created.SessionID, "what animal?")
		transcript, err := f.manager.Transcript(t.Context(), created.SessionID, 0, 1)
		if err != nil {
			t.Fatal(err)
		}
		if got := slices.ContainsFunc(transcript.Events, func(event store.Event) bool {
			return event.Kind == store.HandoffRecorded && strings.Contains(string(event.Payload), `"fromSession":"main-1"`)
		}); got != handed {
			t.Errorf("%s handed off = %t", arguments, got)
		}
	}
}

func TestSessionsAreNotCreatedBeyondTheCaller(t *testing.T) {
	f := open(t)
	if created, failure := f.createFrom("main-1", `{}`); failure != "" || created.Status != store.StatusIdle || created.Branch != "topic" {
		t.Errorf("created = %+v, %s", created, failure)
	}
	for arguments, want := range map[string]string{
		`{"mode":"code"}`:                      "exceeds the permission mode",
		`{"target":"remote"}`:                  "enabled targets: example",
		`{"prompt":" "}`:                       "prompt cannot be blank",
		`{"additionalDirectories":["shared"]}`: "absolute paths",
		`{"newWorktree":true}`:                 "specify repository",
	} {
		if _, failure := f.createFrom("main-1", arguments); !strings.Contains(failure, want) {
			t.Errorf("%s = %q", arguments, failure)
		}
	}
	var spawned acp.Subagent
	if failure := f.call("subagent_spawn", `{"prompt":"hello"}`, &spawned); failure != "" {
		t.Fatal(failure)
	}
	if _, failure := f.createFrom(spawned.SessionID, `{}`); !strings.Contains(failure, "a subagent cannot") {
		t.Errorf("a subagent = %q", failure)
	}
}

func TestSentAttachmentsAreReadable(t *testing.T) {
	f := open(t, acptest.ProfileEnv, acptest.Claude)
	var picture bytes.Buffer
	if err := png.Encode(&picture, image.NewGray(image.Rect(0, 0, 3, 2))); err != nil {
		t.Fatal(err)
	}
	upload := func(name string) store.Attachment {
		attachment, err := f.library.Save(t.Context(), name, picture.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		return attachment
	}
	sent, unsent := upload("sent.png"), upload("unsent.png")
	if err := f.manager.Prompt(t.Context(), "prompt", "main-1", store.NewPrompt(store.PromptPart{Text: "see "}, store.PromptPart{Attachment: &sent})); err != nil {
		t.Fatal(err)
	}
	f.token = f.Register("another-session")
	var read struct {
		Transcript string `json:"transcript"`
	}
	if failure := f.call("history_read", `{"sessionId":"main-1"}`, &read); failure != "" || !strings.Contains(read.Transcript, `[Image: sent.png (attachmentId: "`+sent.ID+`")]`) {
		t.Errorf("read = %+v, %s", read, failure)
	}

	status, body := f.post(call("attachment_read", `{"attachmentId":"`+sent.ID+`"}`))
	var answer struct {
		Result map[string]any `json:"result"`
	}
	if err := json.Unmarshal([]byte(body), &answer); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"content": []any{map[string]any{
		"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(picture.Bytes()),
	}}}
	if status != http.StatusOK || !reflect.DeepEqual(answer.Result, want) {
		t.Errorf("attachment_read = %d %s", status, body)
	}

	for arguments, want := range map[string]string{
		`{"attachmentId":"` + unsent.ID + `"}`:  "attachment not found",
		`{"attachmentId":"missing"}`:            "attachment not found",
		`{"attachmentId":"../` + sent.ID + `"}`: "attachment not found",
		`{}`:                                    "attachmentId is required",
	} {
		if failure := f.call("attachment_read", arguments, nil); failure != want {
			t.Errorf("%s = %q", arguments, failure)
		}
	}
}

func TestHistoryIncludesToolOutputAndSteeredMessages(t *testing.T) {
	f := open(t, acptest.ProfileEnv, acptest.Antigravity)
	if err := f.manager.Prompt(t.Context(), "prompt", "main-1", store.TextPrompt("slow tool")); err != nil {
		t.Fatal(err)
	}
	transcript := func() string {
		var read struct {
			Transcript string `json:"transcript"`
		}
		if failure := f.call("history_read", `{}`, &read); failure != "" {
			t.Fatal(failure)
		}
		return read.Transcript
	}
	f.eventually("starting the tool", func() bool { return strings.HasSuffix(transcript(), "Tool: make") })
	if err := f.manager.Steer(t.Context(), "steer", "main-1", "", store.TextPrompt("join")); err != nil {
		t.Fatal(err)
	}
	f.eventually("delivering the message", func() bool {
		return transcript() == "User:\nslow tool\n\nTool: make\n\nUser:\njoin"
	})
}

func TestStoppingATurnAbortsItsCalls(t *testing.T) {
	f := open(t)
	f.abortedBy(t, "turn", func(context.CancelFunc) { f.AbortTurn(f.token) })
	f.abortedBy(t, "connection", func(cancel context.CancelFunc) { cancel() })
	f.abortedBy(t, "link", func(context.CancelFunc) { f.Revoke(f.token) })
	if status, _ := f.post(`{"jsonrpc":"2.0","id":1,"method":"ping"}`); status != http.StatusUnauthorized {
		t.Errorf("a revoked token = %d", status)
	}
}

func (f *fixture) abortedBy(t *testing.T, name string, stop func(context.CancelFunc)) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	type reply struct {
		body string
		err  error
	}
	replies := make(chan reply, 1)
	go func() {
		response, err := f.send(ctx, http.MethodPost, f.token, "application/json", call("subagent_spawn", `{"prompt":"wait","title":"`+name+`"}`))
		if err != nil {
			replies <- reply{err: err}
			return
		}
		defer response.Body.Close()
		content, err := io.ReadAll(response.Body)
		replies <- reply{string(content), err}
	}()
	child := f.child(name)
	stop(cancel)
	select {
	case got := <-replies:
		if (got.err != nil) != (name == "connection") || got.err == nil && (!strings.Contains(got.body, `"isError":true`) || !strings.Contains(got.body, child.ID)) {
			t.Errorf("%s = %+v", name, got)
		}
	case <-time.After(waitTimeout):
		t.Fatalf("%s left the call blocked", name)
	}
}

func TestLongCallsKeepTheirConnectionAlive(t *testing.T) {
	f := open(t)
	f.keepAlive = time.Millisecond
	response, err := f.send(t.Context(), http.MethodPost, f.token, "application/json, text/event-stream", call("subagent_spawn", `{"prompt":"hello"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	body := string(content)
	_, message, _ := strings.Cut(body, "data: ")
	var answer called
	if err := json.Unmarshal([]byte(message), &answer); err != nil || !strings.Contains(answer.Result.Content[0].Text, "echo: hello") {
		t.Errorf("body = %s, %v", body, err)
	}
	if response.Header.Get("Content-Type") != "text/event-stream" || strings.Count(body, ": working") < 2 {
		t.Errorf("%s: %s", response.Header.Get("Content-Type"), body)
	}
}
