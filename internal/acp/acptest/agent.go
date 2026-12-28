package acptest

import (
	"bufio"
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/shuymn/chaldea/internal/config"
)

const (
	enabledEnv = "CHALDEA_FAKE_ACP"
	journalEnv = "CHALDEA_FAKE_ACP_JOURNAL"
	LoadEnv    = "CHALDEA_FAKE_ACP_LOAD"
	paddingLen = 8 << 10

	tracePrefix = "trace "

	BurstChunks = 300
	BurstDeltas = 50

	MinimalEnv    = "CHALDEA_FAKE_ACP_MINIMAL"
	RefuseForkEnv = "CHALDEA_FAKE_ACP_REFUSE_FORK"

	ModelEnv   = "CHALDEA_FAKE_ACP_MODEL"
	DelayEnv   = "CHALDEA_FAKE_ACP_START_DELAY"
	ProfileEnv = "CHALDEA_FAKE_ACP_PROFILE"

	InitialModeEnv = "CHALDEA_FAKE_ACP_INITIAL_MODE"
	ExtraModeEnv   = "CHALDEA_FAKE_ACP_EXTRA_MODE"

	Claude      = "claude"
	Codex       = "codex"
	Antigravity = "antigravity"

	ChildSession = "child-session-1"

	HoldPrompt = "hold through restarts"
)

type Load string

const (
	LoadUnsupported Load = ""
	LoadSucceeds    Load = "succeeds"
	LoadFails       Load = "fails"
	LoadCrashes     Load = "crashes"
)

func Main(m *testing.M) {
	if os.Getenv(enabledEnv) == "" {
		os.Exit(m.Run())
	}
	if err := serve(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func Target(t testing.TB, journal string, load Load) config.Target {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return config.Target{Command: executable, Env: map[string]string{
		enabledEnv: "1", journalEnv: journal, LoadEnv: string(load),
	}}
}

type Message struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *struct {
		Code int `json:"code"`
	} `json:"error,omitempty"`
}

func Journal(t testing.TB, path string) []Message {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var messages []Message
	for line := range strings.Lines(string(content)) {
		var m Message
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatal(err)
		}
		messages = append(messages, m)
	}
	return messages
}

func TracePrompt(t testing.TB, name string) string {
	t.Helper()
	path, err := filepath.Abs(filepath.Join("..", "..", "testdata", "acp-traces", name+".ndjson"))
	if err != nil {
		t.Fatal(err)
	}
	return tracePrefix + path
}

type object = map[string]any

type agent struct {
	in        *bufio.Reader
	out       io.Writer
	journal   io.Writer
	sessionID string
	model     string
	effort    string
	search    bool
	mode      string
	nextID    int
	tools     toolServer
}

func serve(in io.Reader, out io.Writer) error {
	a := &agent{in: bufio.NewReader(in), out: out, journal: io.Discard, model: cmp.Or(os.Getenv(ModelEnv), "small"), effort: "medium", mode: os.Getenv(InitialModeEnv)}
	if path := os.Getenv(journalEnv); path != "" {
		file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		defer file.Close()
		a.journal = file
	}
	for {
		m, err := a.read()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if err := a.handle(m); err != nil {
			return err
		}
	}
}

func (a *agent) read() (Message, error) {
	var m Message
	line, err := a.in.ReadBytes('\n')
	if err != nil {
		return m, err
	}
	if _, err := a.journal.Write(line); err != nil {
		return m, err
	}
	return m, json.Unmarshal(line, &m)
}

func (a *agent) write(m object) error {
	m["jsonrpc"] = "2.0"
	return json.NewEncoder(a.out).Encode(m)
}

func (a *agent) respond(m Message, result any) error {
	return a.write(object{"id": m.ID, "result": result})
}

func (a *agent) reject(m Message, text string) error {
	return a.write(object{"id": m.ID, "error": object{"code": -32602, "message": text}})
}

func (a *agent) update(kind string, fields object) error {
	fields["sessionUpdate"] = kind
	return a.write(object{"method": "session/update", "params": object{"sessionId": a.sessionID, "update": fields}})
}

func (a *agent) say(text string) error {
	return a.update("agent_message_chunk", object{"content": object{"type": "text", "text": text}})
}

func (a *agent) options() []object {
	choices := func(values ...string) []object {
		var options []object
		for _, value := range values {
			options = append(options, object{"value": value, "name": value})
		}
		return options
	}
	efforts := []string{"medium", "high"}
	if a.model == "small" {
		efforts = append(efforts, "persistent")
	}
	options := []object{
		{"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": a.model, "options": choices("small", "large")},
		{"id": "effort", "name": "Effort", "type": "select", "currentValue": a.effort, "options": choices(efforts...)},
		{"id": "search", "name": "Search", "type": "boolean", "currentValue": a.search},
	}
	if a.mode != "" {
		options = append(options, object{
			"id": "mode", "name": "Mode", "description": "Approval mode", "category": "mode", "type": "select",
			"currentValue": a.mode, "options": choices(realisticModes()...),
		})
	}
	return options
}

func realisticModes() []string {
	offered := []string{"default", "accept-edits", "auto", "plan"}
	if extra := os.Getenv(ExtraModeEnv); extra != "" {
		offered = append(offered, extra)
	}
	return offered
}

func (a *agent) modes() object {
	if a.mode != "" {
		var available []object
		for _, id := range realisticModes() {
			available = append(available, object{"id": id, "name": id})
		}
		return object{"currentModeId": a.mode, "availableModes": available}
	}
	return object{"currentModeId": "ask", "availableModes": []object{{"id": "ask", "name": "Ask"}, {"id": "code", "name": "Code"}}}
}

func (a *agent) handle(m Message) error {
	switch m.Method {
	case "initialize":
		if delay, err := time.ParseDuration(os.Getenv(DelayEnv)); err == nil {
			time.Sleep(delay)
		}
		return a.respond(m, initialized())
	case "session/options":
		return a.respond(m, object{"configOptions": a.options(), "modes": a.modes()})
	case "session/close", "session/delete":
		return a.respond(m, object{})
	case "session/resume":
		return a.resume(m)
	case "_session/steering":
		return a.respond(m, object{"outcome": "promptRequired"})
	case "session/fork":
		return a.fork(m)
	case "session/new":
		a.sessionID = fmt.Sprintf("agent-session-%d", os.Getpid())
		if err := a.connect(m); err != nil {
			return err
		}
		return a.respond(m, object{"sessionId": a.sessionID, "configOptions": a.options(), "modes": a.modes()})
	case "session/load":
		return a.load(m)
	case "session/set_config_option":
		return a.configure(m)
	case "session/set_mode":
		return a.setMode(m)
	case "session/prompt":
		return a.prompt(m)
	default:
		return nil
	}
}

func (a *agent) load(m Message) error {
	switch Load(os.Getenv(LoadEnv)) {
	case LoadFails:
		return a.reject(m, "session is gone")
	case LoadCrashes:
		os.Exit(4)
	}
	var params struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(m.Params, &params); err != nil {
		return err
	}
	a.sessionID = params.SessionID
	if err := a.say("replayed history"); err != nil {
		return err
	}
	return a.respond(m, object{"configOptions": a.options(), "modes": a.modes()})
}

func (a *agent) configure(m Message) error {
	var params struct {
		Type     string `json:"type"`
		ConfigID string `json:"configId"`
		Value    any    `json:"value"`
	}
	if err := json.Unmarshal(m.Params, &params); err != nil {
		return err
	}
	text, _ := params.Value.(string)
	switch {
	case text == "unavailable":
		return a.reject(m, "value is unavailable")
	case params.ConfigID == "effort" && text == "persistent" && a.model != "small":
		return a.reject(m, "effort is not offered by the model")
	case params.ConfigID == "model":
		a.model, a.effort = text, "medium"
	case params.ConfigID == "effort":
		a.effort = text
	case params.ConfigID == "search" && params.Type == "boolean":
		a.search = params.Value.(bool)
	case params.ConfigID == "mode" && a.mode != "":
		if !slices.Contains(realisticModes(), text) {
			return a.reject(m, "unknown mode")
		}
		if err := a.enterMode(text); err != nil {
			return err
		}
	default:
		return a.reject(m, "unknown option")
	}
	return a.respond(m, object{"configOptions": a.options()})
}

func (a *agent) setMode(m Message) error {
	var params struct {
		ModeID string `json:"modeId"`
	}
	if err := json.Unmarshal(m.Params, &params); err != nil {
		return err
	}
	if a.mode != "" {
		if !slices.Contains(realisticModes(), params.ModeID) {
			return a.reject(m, "unknown mode")
		}
		if err := a.enterMode(params.ModeID); err != nil {
			return err
		}
	}
	return a.respond(m, object{})
}

func (a *agent) enterMode(mode string) error {
	if a.mode == mode {
		return nil
	}
	a.mode = mode
	return a.update("current_mode_update", object{"currentModeId": mode})
}

func (a *agent) prompt(m Message) error {
	var params struct {
		Prompt []struct {
			Text string `json:"text"`
		} `json:"prompt"`
	}
	if err := json.Unmarshal(m.Params, &params); err != nil {
		return err
	}
	text := params.Prompt[0].Text
	var count int
	stopReason := "end_turn"
	var err error
	switch {
	case text == "tour":
		err = a.tour()
	case strings.HasPrefix(text, tracePrefix):
		err = a.replay(strings.TrimPrefix(text, tracePrefix))
	case text == "permission":
		err = a.requestPermission()
	case text == "question":
		err = a.requestInput()
	case text == "async question":
		err = a.askAsync()
	case text == "async question after a permission":
		if err = a.requestPermission(); err == nil {
			err = a.askAsync()
		}
	case text == "form":
		err = a.requestForm()
	case text == "withdrawn":
		err = a.withdrawQuestion()
	case text == "own tool":
		err = a.requestOwnTool()
	case strings.HasPrefix(text, "steerable"):
		stopReason, err = a.steerable(text)
	case text == "guarded":
		if err = a.requestPermission(); err == nil {
			stopReason, err = a.steerable(text)
		}
	case text == "slow tool":
		stopReason, err = a.runSlowTool()
	case strings.HasPrefix(text, "/compact"):
		err = a.compact(strings.TrimSpace(strings.TrimPrefix(text, "/compact")))
	case text == "hold steering":
		err = a.holdSteering()
	case text == "native":
		stopReason, err = a.runNative()
	case strings.HasPrefix(text, toolPrefix):
		err = a.callTool(strings.TrimPrefix(text, toolPrefix))
	case text == "wait":
		stopReason, err = "cancelled", a.awaitCancel()
	case strings.HasSuffix(text, HoldPrompt):
		stopReason, err = "cancelled", a.awaitCancel()
	case text == "ignore cancel":
		for {
			if _, err := a.read(); err != nil {
				return err
			}
		}
	case text == "stop reading":
		if err := a.respond(m, object{"stopReason": stopReason}); err != nil {
			return err
		}
		time.Sleep(time.Hour)
	case text == "device token":
		_, inherited := os.LookupEnv(config.DeviceTokenVariable)
		err = a.say(fmt.Sprintf("device token inherited: %t", inherited))
	case text == "malformed chunks":
		for _, fields := range []object{{}, {"content": nil}, {"content": object{"type": "text"}}, {"content": object{"type": "text", "text": 1}}} {
			for _, kind := range []string{"agent_message_chunk", "agent_thought_chunk"} {
				if err := a.update(kind, fields); err != nil {
					return err
				}
			}
		}
	case text == "burst":
		err = a.burst()
	case text == "crash":
		return fmt.Errorf("simulated crash")
	default:
		if _, scanErr := fmt.Sscanf(text, "flood %d", &count); scanErr != nil {
			err = a.say("echo: " + text)
			break
		}
		padding := strings.Repeat("x", paddingLen)
		for range count {
			if err := a.update("agent_thought_chunk", object{"content": object{"type": "text", "text": padding}}); err != nil {
				return err
			}
		}
	}
	if err != nil {
		return err
	}
	return a.respond(m, object{"stopReason": stopReason})
}

func (a *agent) tour() error {
	a.model = "large"
	for _, update := range []struct {
		kind   string
		fields object
	}{
		{"agent_thought_chunk", object{"content": object{"type": "text", "text": "考え中"}}},
		{"agent_message_chunk", object{"content": object{"type": "text", "text": "ストリー"}}},
		{"agent_message_chunk", object{"content": object{"type": "text", "text": "ミング描画"}}},
		{"tool_call", object{"toolCallId": "read-1", "title": "Read main.go", "kind": "read", "status": "pending"}},
		{"tool_call_update", object{"toolCallId": "read-1", "status": "completed", "title": nil}},
		{"tool_call", object{"toolCallId": "edit-1", "title": "Edit main.go", "kind": "edit", "status": "pending"}},
		{"tool_call", object{"toolCallId": "run-1", "title": "Terminal", "status": "pending"}},
		{"tool_call_update", object{"toolCallId": "run-1", "title": "go test ./...", "kind": "execute", "status": "completed"}},
		{"usage_update", object{"used": 1200, "size": 200000}},
		{"session_info_update", object{"title": "Suggested title"}},
		{"config_option_update", object{"configOptions": a.options()}},
		{"current_mode_update", object{"currentModeId": "code"}},
		{"future_update", object{}},
	} {
		if err := a.update(update.kind, update.fields); err != nil {
			return err
		}
	}
	return nil
}

func (a *agent) burst() error {
	if err := a.update("tool_call", object{"toolCallId": "run-1", "title": "make", "kind": "execute", "status": "in_progress"}); err != nil {
		return err
	}
	for i := range BurstChunks {
		if err := a.say(fmt.Sprintf("word%03d ", i)); err != nil {
			return err
		}
		if i%(BurstChunks/BurstDeltas) != 0 {
			continue
		}
		delta := object{"terminal_output_delta": object{"terminal_id": "run-1", "data": fmt.Sprintf("line %d\n", i)}}
		if err := a.update("tool_call_update", object{"toolCallId": "run-1", "_meta": delta}); err != nil {
			return err
		}
	}
	return a.update("tool_call_update", object{"toolCallId": "run-1", "status": "completed", "_meta": object{"terminal_exit": object{"exit_code": 0}}})
}

func (a *agent) request(method string, params any) (Message, error) {
	a.nextID++
	id := fmt.Sprintf(`"agent-%d"`, a.nextID)
	if err := a.write(object{"id": json.RawMessage(id), "method": method, "params": params}); err != nil {
		return Message{}, err
	}
	for {
		m, err := a.read()
		if err != nil || m.Method == "" && string(m.ID) == id {
			return m, err
		}
		if err := a.handle(m); err != nil {
			return m, err
		}
	}
}

func (a *agent) replay(path string) error {
	trace, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	for line := range strings.Lines(string(trace)) {
		var frame struct {
			Method string `json:"method"`
			Params object `json:"params"`
		}
		if err := json.Unmarshal([]byte(line), &frame); err != nil {
			return err
		}
		frame.Params["sessionId"] = a.sessionID
		if frame.Method == "session/request_permission" {
			_, err = a.request(frame.Method, frame.Params)
		} else {
			err = a.write(object{"method": frame.Method, "params": frame.Params})
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (a *agent) requestPermission() error {
	unknown, err := a.request("fs/read_text_file", object{"sessionId": a.sessionID, "path": "/workspace/demo-app/main.go"})
	if err != nil {
		return err
	}
	if unknown.Error == nil || unknown.Error.Code != -32601 {
		return fmt.Errorf("unknown method was not rejected")
	}
	granted, err := a.request("session/request_permission", object{
		"sessionId": a.sessionID,
		"toolCall":  object{"toolCallId": "run-1", "title": "go test ./..."},
		"options": []object{
			{"optionId": "allow", "name": "Allow", "kind": "allow_once"},
			{"optionId": "deny", "name": "Deny", "kind": "reject_once"},
		},
	})
	if err != nil {
		return err
	}
	return a.say(string(granted.Result))
}

func (a *agent) requestInput() error {
	invalid, err := a.request("elicitation/create", object{"sessionId": a.sessionID, "mode": "url", "message": "Sign in", "url": "https://example.com"})
	if err != nil {
		return err
	}
	if invalid.Error == nil || invalid.Error.Code != -32602 {
		return fmt.Errorf("an unsupported elicitation was not rejected")
	}
	answered, err := a.request("elicitation/create", a.databaseQuestion())
	if err != nil {
		return err
	}
	return a.say(string(answered.Result))
}

func (a *agent) databaseQuestion() object {
	return object{
		"sessionId": a.sessionID, "mode": "form", "message": "Which database?",
		"requestedSchema": object{"type": "object", "properties": object{
			"question_0": object{"type": "string", "title": "Storage", "oneOf": []object{
				{"const": "sqlite", "title": "SQLite", "description": "Embedded"},
				{"const": "postgres", "title": "PostgreSQL"},
			}},
			"question_0_custom": object{"type": "string", "title": "Other"},
		}},
	}
}

func (a *agent) awaitCancel() error {
	if err := a.say("waiting"); err != nil {
		return err
	}
	for {
		m, err := a.read()
		if err != nil || m.Method == "session/cancel" {
			return err
		}
		if err := a.handle(m); err != nil {
			return err
		}
	}
}
