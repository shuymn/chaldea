package acp

import (
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/acp/acptest"
	"github.com/shuymn/chaldea/internal/store"
)

func form(t *testing.T, properties, required string) request {
	t.Helper()
	r, err := decodeElicitation(json.RawMessage(`{"mode":"form","message":"Pick","requestedSchema":{"type":"object","properties":` + properties + `,"required":` + required + `}}`))
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestFormsBecomeQuestions(t *testing.T) {
	r := form(t, `{
		"q10":{"type":"boolean","title":"Ship?"},
		"q2":{"type":"array","title":"Areas","items":{"anyOf":[{"const":"1","title":"Web"},{"const":"2","title":"Daemon"}]}},
		"q2_other":{"type":"string"},
		"q1":{"type":"string","enum":["a","b"]},"q1__other":{"type":"string"},
		"q3":{"type":"integer"},"q4":{"type":"number"},"q5":{"type":"string","description":"Why?"},
		"q5_note":{"type":"string"}
	}`, `["q1"]`)
	var got []string
	for _, f := range r.form {
		got = append(got, fmt.Sprintf("%s %s %q %q custom=%t multi=%t required=%t companion=%s", f.ID, f.Type, f.Header, f.Text, f.AllowCustom, f.MultiSelect, f.Required, f.companion))
	}
	want := []string{
		`q5 string "" "Why?" custom=true multi=false required=false companion=`,
	}
	if len(r.form) != 7 || !slices.Contains(got, want[0]) {
		t.Errorf("form = %s", strings.Join(got, "\n"))
	}
	numbered := form(t, `{"q10":{"type":"boolean"},"q2":{"type":"boolean"},"q1":{"type":"boolean"}}`, `[]`)
	if numbered.form[0].ID != "q1" || numbered.form[2].ID != "q10" {
		t.Errorf("order = %+v", numbered.form)
	}
	if empty := form(t, `{}`, `[]`); empty.isQuestion() || len(empty.options) != 2 {
		t.Errorf("confirmation = %+v", empty)
	}
	for _, invalid := range []string{
		`{"mode":"url","message":"x"}`,
		`{"mode":"form","requestedSchema":{"properties":[]}}`,
		`{"mode":"form","requestedSchema":{"properties":{"a":{"type":"object"}}}}`,
		`{"mode":"form","requestedSchema":{"properties":{"a":{"type":"array"}}}}`,
		`{"mode":"form","requestedSchema":{"properties":{"a":{"type":"string","enum":["x","x"]}}}}`,
	} {
		if _, err := decodeElicitation(json.RawMessage(invalid)); err == nil {
			t.Errorf("%s was accepted", invalid)
		}
	}
}

func TestAnswersFollowEachAgentsForm(t *testing.T) {
	const (
		claude = `{"question_0":{"type":"string","oneOf":[{"const":"A","title":"A"}]},"question_0_custom":{"type":"string"}}`
		codex  = `{"db":{"type":"string","title":"Which?","_meta":{"codex":{"isOther":true}},"oneOf":[{"const":"A","title":"A"},{"const":"None of the above","title":"None of the above"}]},
			"db_note1":{"type":"string","_meta":{"codex":{"role":"user_note","questionId":"db"}}}}`
		antigravity = `{"q1":{"type":"string","oneOf":[{"const":"1","title":"First"}]},"q1_other":{"type":"string"},
			"q2":{"type":"array","items":{"enum":["1","2"]}},"q2_other":{"type":"string"}}`
		typed = `{"flag":{"type":"boolean"},"count":{"type":"integer"},"ratio":{"type":"number"},"text":{"type":"string"}}`
	)
	pick := func(ids ...string) Answer { return Answer{SelectedIDs: ids} }
	write := func(text string) Answer { return Answer{CustomText: text} }
	for _, tt := range []struct {
		schema   string
		required string
		answers  map[string]Answer
		want     string
	}{
		{claude, `[]`, map[string]Answer{"question_0": {SelectedIDs: []string{"A"}, CustomText: "but fast"}}, `{"question_0":"A","question_0_custom":"but fast"}`},
		{claude, `[]`, map[string]Answer{"question_0": write("other")}, `{"question_0_custom":"other"}`},
		{claude, `[]`, map[string]Answer{}, ""},
		{codex, `["db"]`, map[string]Answer{"db": write("sqlite")}, `{"db":"None of the above","db_note1":"sqlite"}`},
		{codex, `["db"]`, map[string]Answer{"db": {SelectedIDs: []string{"A"}, CustomText: "WAL"}}, `{"db":"A","db_note1":"WAL"}`},
		{antigravity, `["q1"]`, map[string]Answer{"q1": pick("1"), "q2": {SelectedIDs: []string{"2", "1"}, CustomText: "x"}}, `{"q1":"1","q2":["2","1"],"q2_other":"x"}`},
		{antigravity, `["q1"]`, map[string]Answer{"q1": write("mine")}, `{"q1_other":"mine"}`},
		{antigravity, `["q1"]`, map[string]Answer{"q1": {SelectedIDs: []string{"1"}, CustomText: "mine"}}, ""},
		{antigravity, `["q1"]`, map[string]Answer{"q2": pick("1")}, ""},
		{typed, `[]`, map[string]Answer{"flag": pick("false"), "count": write("3"), "ratio": write("0.5"), "text": write("a b")}, `{"count":3,"flag":false,"ratio":0.5,"text":"a b"}`},
		{typed, `[]`, map[string]Answer{"count": write("3.5")}, ""},
		{typed, `[]`, map[string]Answer{"ratio": write("Inf")}, ""},
		{typed, `[]`, map[string]Answer{"flag": write("yes")}, ""},
		{typed, `[]`, map[string]Answer{"missing": write("x")}, ""},
	} {
		answer := outcome{Outcome: answered, Answers: tt.answers}
		err := form(t, tt.schema, tt.required).accept(&answer)
		content, encodeErr := json.Marshal(answer.content)
		if (err != nil) != (tt.want == "") || err == nil && (encodeErr != nil || string(content) != tt.want) {
			t.Errorf("%v = %s, %v; want %s", tt.answers, content, err, tt.want)
		}
	}
}

func (f *fixture) reply() string {
	f.t.Helper()
	return textOf(f.t, f.until(store.AgentMessage).Payload).Content.Text
}

func TestSecretAnswersAreNotRecorded(t *testing.T) {
	f := openSession(t, time.Hour)
	f.prompt("prompt", "form")
	var asked struct {
		QuestionID string     `json:"questionId"`
		Questions  []Question `json:"questions"`
	}
	decode(t, f.until(store.QuestionRequested), &asked)
	if len(asked.Questions) != 2 || asked.Questions[0].Text != "Where?" || asked.Questions[0].Header != "Deploy" || !asked.Questions[1].Secret {
		t.Errorf("asked = %+v", asked)
	}
	if err := f.Answer(t.Context(), "answer", f.id, asked.QuestionID, "accept", map[string]Answer{
		"target": {CustomText: "canary"}, "token": {CustomText: "generic-secret"},
	}); err != nil {
		t.Fatal(err)
	}
	if options := asked.Questions[0].Options; len(options) != 1 || options[0].ID != "staging" {
		t.Errorf("options = %+v", options)
	}
	resolved := f.until(store.QuestionResolved)
	if strings.Contains(string(resolved.Payload), "generic-secret") || summaryOf(t, resolved) != "Where? — canary · Token?" {
		t.Errorf("resolved = %s", resolved.Payload)
	}
	if got := f.reply(); got != `{"action":"accept","content":{"target":"None of the above","target_note":"canary","token":"generic-secret"}}` {
		t.Errorf("agent received %s", got)
	}
}

func summaryOf(t *testing.T, resolved store.Event) string {
	t.Helper()
	var payload struct {
		Summary string `json:"summary"`
	}
	decode(t, resolved, &payload)
	return payload.Summary
}

func TestSkippedQuestionsAreSummarized(t *testing.T) {
	f := openSession(t, time.Hour)
	f.prompt("prompt", "form")
	if err := f.Answer(t.Context(), "skip", f.id, f.asked(), "decline", nil); err != nil {
		t.Fatal(err)
	}
	if summary := summaryOf(t, f.until(store.QuestionResolved)); summary != "Where? · Token?" {
		t.Errorf("summary = %q", summary)
	}
}

func TestOnlyASyntheticOptionIsHidden(t *testing.T) {
	const none = `"oneOf":[{"const":"A","title":"A"},{"const":"None of the above","title":"None of the above"}]`
	for schema, want := range map[string]int{
		`{"db":{"type":"string","_meta":{"codex":{}},` + none + `},"db_other":{"type":"string"}}`: 1,
		`{"db":{"type":"string",` + none + `},"db_note":{"type":"string"}}`:                       1,
		`{"db":{"type":"string",` + none + `},"db_other":{"type":"string"}}`:                      2,
		`{"db":{"type":"string","_meta":{"codex":{}},` + none + `}}`:                              2,
	} {
		if options := form(t, schema, `[]`).form[0].Options; len(options) != want {
			t.Errorf("%s = %+v", schema, options)
		}
	}
}

func TestWithdrawnQuestionsAreResolved(t *testing.T) {
	f := openSession(t, time.Hour)
	f.prompt("prompt", "withdrawn")
	f.until(store.QuestionRequested)
	if resolved := f.until(store.QuestionResolved); !strings.Contains(string(resolved.Payload), `"status":"working"`) || !strings.Contains(string(resolved.Payload), `"cancelled"`) || summaryOf(t, resolved) != "" {
		t.Errorf("resolved = %s", resolved.Payload)
	}
	if got := f.reply(); got != `{"action":"cancel"}` {
		t.Errorf("agent received %s", got)
	}
}

func (f *fixture) ask(id, method, params string) {
	f.t.Helper()
	l := f.conversation(f.id).connected()
	if err := l.request(newConn(io.Discard), json.RawMessage(id), method, json.RawMessage(params)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) withdraw(id string) {
	f.t.Helper()
	if err := f.conversation(f.id).connected().notification("$/cancel_request", json.RawMessage(`{"requestId":`+id+`}`)); err != nil {
		f.t.Fatal(err)
	}
}

func TestStatusFollowsTheRequestsThatRemainOpen(t *testing.T) {
	f := openSession(t, time.Hour)
	session, err := f.Store.Session(t.Context(), f.id)
	if err != nil {
		t.Fatal(err)
	}
	question := `{"sessionId":"` + session.ACPSessionID + `","mode":"form","message":"Continue?","requestedSchema":{"properties":{"a":{"type":"string"}}}}`
	approval := `{"sessionId":"` + session.ACPSessionID + `","toolCall":{"toolCallId":"x","title":"make"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]}`
	expect := func(want store.Status) {
		t.Helper()
		if stored, err := f.Store.Session(t.Context(), f.id); err != nil || stored.Status != want {
			t.Errorf("status = %q, %v; want %q", stored.Status, err, want)
		}
	}
	f.ask("1", "elicitation/create", question)
	f.ask("2", "elicitation/create", question)
	f.withdraw("1")
	expect(store.StatusInput)
	f.prompt("prompt", "wait")
	expect(store.StatusInput)
	f.ask("3", "session/request_permission", approval)
	expect(store.StatusApproval)
	f.withdraw("2")
	expect(store.StatusApproval)
	f.withdraw("3")
	expect(store.StatusWorking)
	f.ask("4", "elicitation/create", question)
	expect(store.StatusInput)
	if err := f.Cancel(t.Context(), "cancel", f.id); err != nil {
		t.Fatal(err)
	}
	f.untilCancelled()
	expect(store.StatusIdle)
}

func TestInteractionPermissionsAreQuestions(t *testing.T) {
	r, err := decodePermission(json.RawMessage(`{"toolCall":{"toolCallId":"interaction_1","title":"Which plan?"},"options":[{"optionId":"1","name":"First"},{"optionId":"2","name":"Second"}]}`))
	if err != nil || !r.isQuestion() || r.form[0].Text != "Which plan?" || r.form[0].Options[1].Label != "Second" {
		t.Fatalf("request = %+v, %v", r, err)
	}
	for _, tt := range []struct {
		answer outcome
		want   string
	}{
		{outcome{Outcome: answered, Answers: map[string]Answer{interactionField: {SelectedIDs: []string{"2"}}}}, `{"outcome":{"outcome":"selected","optionId":"2"}}`},
		{outcome{Outcome: declined}, `{"outcome":{"outcome":"cancelled"}}`},
	} {
		if err := r.accept(&tt.answer); err != nil {
			t.Fatal(err)
		}
		if encoded, err := json.Marshal(r.encode(tt.answer)); err != nil || string(encoded) != tt.want {
			t.Errorf("encoded = %s, %v", encoded, err)
		}
	}
}

func TestOnlyHarmlessChaldeaToolsAreTrusted(t *testing.T) {
	direct := func(tool, input string) string {
		return `{"title":"mcp__chaldea__` + tool + `","rawInput":` + input + `}`
	}
	shapes := map[string]func(tool, input string) string{
		"direct": direct,
		"antigravity direct": func(tool, input string) string {
			return `{"title":"Run mcp_chaldea_` + tool + `","rawInput":` + input + `}`
		},
		"antigravity": func(tool, input string) string {
			return `{"name":"call_mcp_tool","title":"Run call_mcp_tool","rawInput":{"ServerName":"chaldea","ToolName":"` + tool + `","Arguments":` + input + `}}`
		},
		"codex": func(tool, input string) string {
			return `{"title":"chaldea: ` + tool + `","rawInput":{"server":"chaldea","tool":"` + tool + `","arguments":` + input + `},"_meta":{"is_mcp_tool_call":true}}`
		},
		"codex approval": func(tool, input string) string {
			return `{"title":"MCP tool call approval","rawInput":{"serverName":"chaldea","tool":"` + tool + `","arguments":` + input + `},"_meta":{"is_mcp_tool_approval":true}}`
		},
	}
	expect := func(raw string, want bool) {
		t.Helper()
		var call toolCall
		if err := json.Unmarshal([]byte(raw), &call); err != nil {
			t.Fatal(err)
		}
		if got := call.callsTrustedTool("example"); got != want {
			t.Errorf("%s = %t", raw, got)
		}
	}
	for _, shape := range shapes {
		for _, tt := range []struct {
			tool, input string
			want        bool
		}{
			{"history_search", `{"query":"x"}`, true},
			{"history_read", `{}`, true},
			{"attachment_read", `{"attachmentId":"x"}`, true},
			{"artifact_upsert", `{"kind":"markdown","title":"x"}`, true},
			{"artifact_upsert", `{"kind":"widget","title":"x"}`, false},
			{"artifact_upsert", `{"kind":"markdown","Kind":"widget"}`, false},
			{"artifact_upsert", `{}`, false},
			{"subagent_spawn", `{"prompt":"x"}`, true},
			{"subagent_spawn", `{"prompt":"x","target":""}`, true},
			{"subagent_spawn", `{"prompt":"x","target":"example"}`, true},
			{"subagent_spawn", `{"prompt":"x","target":"other"}`, false},
			{"subagent_spawn", `{"prompt":"x","target":1}`, false},
			{"subagent_spawn", `{}`, false},
			{"session_create", `{}`, false},
			{"session_create", `{"prompt":"x"}`, false},
			{"unknown", `{}`, false},
		} {
			expect(shape(tt.tool, tt.input), tt.want)
		}
	}
	for raw, want := range map[string]bool{
		`{"title":"mcp__chaldea__history_read"}`:                                                                                          true,
		`{"title":"Run mcp_chaldea_subagent_spawn"}`:                                                                                      false,
		`{"title":"mcp__chaldea__artifact_upsert"}`:                                                                                       false,
		`{"title":"mcp__chaldea_evil__history_read"}`:                                                                                     false,
		`{"title":"mcp__chaldea__history_read; rm -rf /"}`:                                                                                false,
		direct("history_read", `{"command":"x"}`):                                                                                         false,
		`{"name":"Bash","title":"mcp__chaldea__history_read"}`:                                                                            false,
		`{"name":"call_mcp_tool","rawInput":{"ServerName":"chaldea"}}`:                                                                    false,
		`{"name":"call_mcp_tool","rawInput":{"ServerName":"docs","ToolName":"history_read"}}`:                                             false,
		`{"title":"chaldea: history_read","rawInput":{"server":"chaldea","tool":"history_read"}}`:                                         false,
		`{"title":"MCP tool call approval","rawInput":{"serverName":"chaldea"},"_meta":{"is_mcp_tool_approval":true}}`:                    false,
		`{"title":"MCP tool call approval","rawInput":{"serverName":"docs","tool":"history_read"},"_meta":{"is_mcp_tool_approval":true}}`: false,
		`{"kind":"execute"}`: false,
	} {
		expect(raw, want)
	}
}

func TestTrustedCallsAreAllowedOnce(t *testing.T) {
	once, always := permissionOption{ID: "once", Kind: "allow_once"}, permissionOption{ID: "always", Kind: "allow_always"}
	for want, options := range map[string][]permissionOption{
		"once": {always, once}, "always": {always}, "": {{ID: "no", Kind: "reject_once"}},
	} {
		if granted, ok := (request{options: options}).grant(); granted.OptionID != want || ok != (want != "") {
			t.Errorf("%v = %+v, %t", options, granted, ok)
		}
	}
}

func (f *fixture) asked() (id string) {
	f.t.Helper()
	var question struct {
		QuestionID string `json:"questionId"`
	}
	decode(f.t, f.until(store.QuestionRequested), &question)
	return question.QuestionID
}

func (f *fixture) status() store.Status {
	f.t.Helper()
	session, err := f.Store.Session(f.t.Context(), f.id)
	if err != nil {
		f.t.Fatal(err)
	}
	return session.Status
}

func (f *fixture) exchanged(from int) []string {
	f.t.Helper()
	var received []string
	for _, m := range acptest.Journal(f.t, f.journal) {
		if m.Method == "session/prompt" || m.Method == "" && len(m.Result) > 0 {
			received = append(received, m.Method+string(m.Result))
		}
	}
	return received[min(from, len(received)):]
}

func TestAsyncQuestionsOutliveTheirTurn(t *testing.T) {
	answer := map[string]Answer{"question_0": {SelectedIDs: []string{"sqlite"}, CustomText: "with WAL"}}
	for _, tt := range []struct {
		name, action string
		want         []string
	}{
		{"accepted", "accept", []string{`{"action":"cancel"}`, "session/prompt"}},
		{"declined", "decline", []string{`{"action":"decline"}`}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Codex)
			f.prompt("prompt", "async question")
			id := f.asked()
			if completed := f.until(store.TurnCompleted); !strings.Contains(string(completed.Payload), `"status":"input"`) || f.status() != store.StatusInput {
				t.Errorf("completed = %s with status %s", completed.Payload, f.status())
			}
			if err := f.Answer(t.Context(), "answer", f.id, id, tt.action, answer); err != nil {
				t.Fatal(err)
			}
			if tt.action == "accept" {
				want := []string{"turn", "user: > Which database?\n\nSQLite\nwith WAL", "agent: echo: > Which database?\n\nSQLite\nwith WAL"}
				if said := f.conversationOf(1); !slices.Equal(said, want) {
					t.Errorf("said %q", said)
				}
			}
			f.eventually("answering the agent", func() bool { return len(f.exchanged(1)) == len(tt.want) })
			if got := f.exchanged(1); !slices.Equal(got, tt.want) || f.status() != store.StatusIdle {
				t.Errorf("agent received %q, status %s", got, f.status())
			}
		})
	}
}

func TestAnAsyncAnswerJoinsTheRunningTurn(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Codex)
	f.prompt("prompt", "async question")
	id := f.asked()
	f.until(store.TurnCompleted)
	f.prompt("next", "wait")
	f.untilStreamed()
	if f.status() != store.StatusInput {
		t.Errorf("status = %s", f.status())
	}
	if err := f.Answer(t.Context(), "answer", f.id, id, "accept", map[string]Answer{"question_0": {SelectedIDs: []string{"sqlite"}}}); err != nil {
		t.Fatal(err)
	}
	f.eventually("answering the agent", func() bool { return len(f.exchanged(2)) == 1 })
	if got := f.exchanged(2)[0]; got != `{"action":"accept","content":{"question_0":"sqlite"}}` || f.status() != store.StatusWorking {
		t.Errorf("agent received %s, status %s", got, f.status())
	}
}

func TestAsyncQuestionsEndWithTheirSession(t *testing.T) {
	for name, end := range map[string]func(*fixture) error{
		"stop": func(f *fixture) error { return f.Cancel(f.t.Context(), "end", f.id) },
		"handoff": func(f *fixture) error {
			return f.HandOff(f.t.Context(), "end", f.id, store.Prompt{})
		},
		"settle": func(f *fixture) error { return f.SetLifecycle(f.t.Context(), "end", f.id, store.LifecycleSettled) },
		"lost":   func(f *fixture) error { f.conversation(f.id).connected().stop(); return nil },
	} {
		t.Run(name, func(t *testing.T) {
			f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Codex)
			f.prompt("prompt", "async question")
			f.asked()
			f.until(store.TurnCompleted)
			if err := end(f); err != nil {
				t.Fatal(err)
			}
			if resolved := f.until(store.QuestionResolved); !strings.Contains(string(resolved.Payload), `"cancelled"`) || f.status() != store.StatusIdle {
				t.Errorf("resolved = %s, status %s", resolved.Payload, f.status())
			}
		})
	}
}

func TestASettledSessionKeepsItsAgentWhileAQuestionIsOpen(t *testing.T) {
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Codex)
	c := f.conversation(f.id)
	f.prompt("prompt", "async question after a permission")
	var permission struct {
		PermissionID string `json:"permissionId"`
	}
	decode(t, f.until(store.PermissionRequested), &permission)
	if err := f.SetLifecycle(t.Context(), "settle", f.id, store.LifecycleSettled); err != nil {
		t.Fatal(err)
	}
	if err := f.Respond(t.Context(), "respond", f.id, permission.PermissionID, "allow"); err != nil {
		t.Fatal(err)
	}
	id := f.asked()
	f.until(store.TurnCompleted)
	c.release()
	if c.connected() == nil {
		t.Fatal("the agent was released with an open question")
	}
	if err := f.Answer(t.Context(), "answer", f.id, id, "decline", nil); err != nil {
		t.Fatal(err)
	}
	f.eventually("releasing the agent", func() bool { return c.connected() == nil })
}

func TestAReactivatedSessionKeepsItsAgent(t *testing.T) {
	setLifecycle := func(f *fixture, lifecycle store.Lifecycle) {
		f.t.Helper()
		if err := f.SetLifecycle(f.t.Context(), string(lifecycle), f.id, lifecycle); err != nil {
			f.t.Fatal(err)
		}
	}
	t.Run("settled while idle", func(t *testing.T) {
		f := openSession(t, time.Hour)
		c := f.conversation(f.id)
		if err := c.acquire(t.Context()); err != nil {
			t.Fatal(err)
		}
		l := c.connected()
		setLifecycle(f, store.LifecycleSettled)
		setLifecycle(f, store.LifecycleActive)
		c.yield()
		c.release()
		if l == nil || c.connected() != l {
			t.Error("the agent was released after the session was reactivated")
		}
	})
	t.Run("settled during a turn", func(t *testing.T) {
		f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Codex)
		c := f.conversation(f.id)
		f.prompt("prompt", "async question after a permission")
		var permission struct {
			PermissionID string `json:"permissionId"`
		}
		decode(t, f.until(store.PermissionRequested), &permission)
		l := c.connected()
		setLifecycle(f, store.LifecycleSettled)
		if err := f.Respond(t.Context(), "respond", f.id, permission.PermissionID, "allow"); err != nil {
			t.Fatal(err)
		}
		id := f.asked()
		f.until(store.TurnCompleted)
		setLifecycle(f, store.LifecycleActive)
		c.release()
		if f.status() != store.StatusInput {
			t.Errorf("status = %s with an open question", f.status())
		}
		if err := f.Answer(t.Context(), "answer", f.id, id, "decline", nil); err != nil {
			t.Fatal(err)
		}
		c.release()
		if l == nil || c.connected() != l {
			t.Error("the agent was released after the session was reactivated")
		}
	})
}

func TestStepListsBecomePlans(t *testing.T) {
	const (
		session = "11111111-1111-4111-8111-111111111111"
		child   = "22222222-2222-4222-8222-222222222222"
	)
	f := openSession(t, time.Hour, acptest.ProfileEnv, acptest.Antigravity)
	c := f.conversation(f.id)
	c.mu.Lock()
	c.link.acpSessionID = session
	c.mu.Unlock()
	f.committed()
	steps := func(id string) string {
		return `{"sessionUpdate":"tool_call","toolCallId":"` + id + `","title":"Run update_steps","rawInput":{"steps":[{"title":"Read","status":"done"},{"title":"Write","status":"in_progress"}]}}`
	}
	f.update(
		steps("a"), steps("a"), `{"sessionUpdate":"tool_call_update","toolCallId":"a","status":"completed"}`,
		steps(child+":a"), `{"sessionUpdate":"tool_call_update","toolCallId":"`+child+`:a","status":"completed"}`,
		`{"sessionUpdate":"plan_update","plan":{"type":"markdown","planId":"p","content":"# Plan"}}`, `{"sessionUpdate":"plan_removed","planId":"p"}`,
		`{"sessionUpdate":"compaction_update","compactionId":"c","status":"in_progress"}`,
		`{"sessionUpdate":"compaction_summary_chunk","compactionId":"c","content":{"type":"text","text":"short"}}`,
		`{"sessionUpdate":"usage_update","used":3,"size":0}`,
	)
	events := f.committed()
	want := []store.Kind{
		store.PlanUpdated, store.ToolCall, store.ToolUpdate, store.PlanUpdated, store.PlanUpdated, store.CompactionUpdated, store.CompactionUpdated,
	}
	if got := kindsOf(events); !slices.Equal(got, want) {
		t.Fatalf("events = %v", got)
	}
	var planned struct {
		Plan struct {
			Type    string              `json:"type"`
			PlanID  string              `json:"planId"`
			Entries []map[string]string `json:"entries"`
		} `json:"plan"`
	}
	decode(t, events[0], &planned)
	if planned.Plan.Type != "items" || planned.Plan.PlanID == "" || !reflect.DeepEqual(planned.Plan.Entries, []map[string]string{
		{"content": "Read", "status": "completed", "priority": "medium"}, {"content": "Write", "status": "in_progress", "priority": "medium"},
	}) {
		t.Errorf("plan = %s", events[0].Payload)
	}
	if events[5].InHandoff {
		t.Error("compactions are part of handoffs")
	}
}
