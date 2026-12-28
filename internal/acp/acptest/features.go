package acptest

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
)

const toolPrefix = "tool "

type toolServer struct {
	Name    string `json:"name"`
	URL     string `json:"url"`
	Headers []struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	} `json:"headers"`
}

func initialized() object {
	capabilities := object{"loadSession": os.Getenv(LoadEnv) != string(LoadUnsupported)}
	sessions := object{"additionalDirectories": object{}}
	result := object{"protocolVersion": 1, "agentCapabilities": capabilities}
	if os.Getenv(MinimalEnv) != "" {
		return result
	}
	capabilities["promptCapabilities"] = object{"image": true}
	capabilities["mcpCapabilities"] = object{"http": true, "sse": false}
	capabilities["sessionCapabilities"] = sessions
	profile := os.Getenv(ProfileEnv)
	if profile == "" {
		return result
	}
	sessions["resume"], sessions["close"], sessions["fork"] = object{}, object{}, object{}
	if profile == Antigravity {
		capabilities["_meta"] = object{"antigravity": object{"systemPrompt": object{"append": true}}}
		return result
	}
	sessions["options"], sessions["delete"], sessions["systemPrompt"] = object{}, object{}, object{}
	result["_meta"] = object{"steering": object{"supported": true}}
	if profile == Codex {
		sessions["_meta"] = object{"ephemeral": object{}}
	}
	return result
}

func (a *agent) connect(m Message) error {
	var params struct {
		MCPServers []json.RawMessage `json:"mcpServers"`
	}
	if err := json.Unmarshal(m.Params, &params); err != nil {
		return err
	}
	for _, raw := range params.MCPServers {
		var server toolServer
		if json.Unmarshal(raw, &server) == nil && server.Name == "chaldea" {
			a.tools = server
		}
	}
	return nil
}

func (a *agent) resume(m Message) error {
	var params struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(m.Params, &params); err != nil {
		return err
	}
	a.sessionID = params.SessionID
	if err := a.connect(m); err != nil {
		return err
	}
	a.model, a.effort = "large", "medium"
	return a.respond(m, object{"configOptions": a.options(), "modes": a.modes()})
}

func (a *agent) fork(m Message) error {
	if os.Getenv(RefuseForkEnv) != "" {
		return a.reject(m, "session cannot be forked")
	}
	a.sessionID = fmt.Sprintf("forked-session-%d", os.Getpid())
	if err := a.connect(m); err != nil {
		return err
	}
	return a.respond(m, object{"sessionId": a.sessionID, "configOptions": a.options(), "modes": a.modes()})
}

func (a *agent) callTool(call string) error {
	name, arguments, _ := strings.Cut(call, " ")
	body, err := json.Marshal(object{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": object{"name": name, "arguments": json.RawMessage(arguments)},
	})
	if err != nil {
		return err
	}
	request, err := http.NewRequest(http.MethodPost, a.tools.URL, bytes.NewReader(body))
	if err != nil {
		return err
	}
	for _, header := range a.tools.Headers {
		request.Header.Set(header.Name, header.Value)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	content, err := io.ReadAll(response.Body)
	if err != nil {
		return err
	}
	return a.say(string(content))
}

func (a *agent) steerable(text string) (stopReason string, err error) {
	if err := a.say("before"); err != nil {
		return "", err
	}
	for {
		m, err := a.read()
		if err != nil {
			return "", err
		}
		var params struct {
			Prompt []struct {
				Text string `json:"text"`
			} `json:"prompt"`
		}
		switch m.Method {
		case "session/cancel":
			return "cancelled", nil
		case "_session/steering":
			if err := json.Unmarshal(m.Params, &params); err != nil {
				return "", err
			}
			outcome := "injected"
			if text == "steerable once idle" {
				outcome = "promptRequired"
			}
			if err := a.respond(m, object{"outcome": outcome}); err != nil {
				return "", err
			}
			return "end_turn", a.say(" after " + params.Prompt[0].Text)
		case "session/prompt":
			if err := json.Unmarshal(m.Params, &params); err != nil {
				return "", err
			}
			for _, step := range []func() error{
				func() error { return a.update("usage_update", object{"used": 1, "size": 0}) },
				func() error { return a.say("after " + params.Prompt[0].Text) },
				func() error { return a.respond(m, object{"stopReason": "end_turn"}) },
			} {
				if err := step(); err != nil {
					return "", err
				}
			}
			return "end_turn", nil
		default:
			if err := a.handle(m); err != nil {
				return "", err
			}
		}
	}
}

func (a *agent) runSlowTool() (stopReason string, err error) {
	content := []object{{"type": "content", "content": object{"type": "text", "text": "running"}}}
	if err := a.update("tool_call", object{"toolCallId": "slow-1", "title": "make", "kind": "execute", "status": "in_progress", "content": content}); err != nil {
		return "", err
	}
	var steered []Message
	for {
		m, err := a.read()
		if err != nil {
			return "", err
		}
		switch m.Method {
		case "session/prompt":
			steered = append(steered, m)
		case "session/cancel":
			for _, prompt := range steered {
				if err := a.respond(prompt, object{"stopReason": "cancelled"}); err != nil {
					return "", err
				}
			}
			return "cancelled", nil
		default:
			if err := a.handle(m); err != nil {
				return "", err
			}
		}
	}
}

func (a *agent) compact(instructions string) error {
	switch instructions {
	case "reply":
		return a.say("nothing to compact")
	case "announce":
		return a.update("compaction_update", object{"compactionId": "native", "status": "completed"})
	default:
		return a.update("usage_update", object{"used": 1, "size": 100})
	}
}

func (a *agent) holdSteering() error {
	if err := a.say("before"); err != nil {
		return err
	}
	var held []Message
	for len(held) < 2 {
		m, err := a.read()
		if err != nil {
			return err
		}
		if m.Method == "_session/steering" {
			held = append(held, m)
		} else if err := a.handle(m); err != nil {
			return err
		}
	}
	for _, m := range held {
		if err := a.respond(m, object{"outcome": "injected"}); err != nil {
			return err
		}
	}
	return nil
}

func (a *agent) requestForm() error {
	form := object{
		"sessionId": a.sessionID, "mode": "form", "message": "Codex needs your input to continue.",
		"requestedSchema": object{"type": "object", "required": []string{"target", "token"}, "properties": object{
			"target": object{
				"type": "string", "title": "Where?", "description": "Deploy", "_meta": object{"codex": object{"isOther": true, "isSecret": false}},
				"oneOf": []object{{"const": "staging", "title": "Staging"}, {"const": "None of the above", "title": "None of the above"}},
			},
			"target_note": object{"type": "string", "title": "Note", "_meta": object{"codex": object{"questionId": "target", "role": "user_note"}}},
			"token":       object{"type": "string", "title": "Token?", "_meta": object{"codex": object{"isSecret": true}}},
		}},
	}
	answered, err := a.request("elicitation/create", form)
	if err != nil {
		return err
	}
	return a.say(string(answered.Result))
}

func (a *agent) askAsync() error {
	question := a.databaseQuestion()
	question["_meta"] = object{"codex": object{"delivery": "async"}}
	return a.write(object{"id": "async-1", "method": "elicitation/create", "params": question})
}

func (a *agent) withdrawQuestion() error {
	const id = `"withdrawn-1"`
	if err := a.write(object{"id": json.RawMessage(id), "method": "elicitation/create", "params": a.databaseQuestion()}); err != nil {
		return err
	}
	if err := a.write(object{"method": "$/cancel_request", "params": object{"requestId": json.RawMessage(id)}}); err != nil {
		return err
	}
	m, err := a.read()
	if err != nil {
		return err
	}
	return a.say(string(m.Result))
}

func (a *agent) requestOwnTool() error {
	call := object{"toolCallId": "own-1", "title": "chaldea: history_search", "kind": "execute", "status": "pending",
		"rawInput": object{"server": "chaldea", "tool": "history_search"}, "_meta": object{"is_mcp_tool_call": true}}
	if err := a.update("tool_call", call); err != nil {
		return err
	}
	granted, err := a.request("session/request_permission", object{
		"sessionId": a.sessionID, "toolCall": object{"toolCallId": "own-1", "kind": "execute", "status": "pending"},
		"options": []object{
			{"optionId": "once", "name": "Allow", "kind": "allow_once"},
			{"optionId": "session", "name": "Allow for this session", "kind": "allow_always"},
			{"optionId": "no", "name": "Cancel", "kind": "reject_once"},
		},
	})
	if err != nil {
		return err
	}
	return a.say(string(granted.Result))
}

func (a *agent) childUpdate(kind string, fields object) error {
	fields["sessionUpdate"] = kind
	return a.write(object{"method": "session/update", "params": object{"sessionId": ChildSession, "update": fields}})
}

func (a *agent) runNative() (stopReason string, err error) {
	content := []object{{"type": "text", "text": "count the files"}}
	message := object{"messageId": "launch-1", "senderSessionId": a.sessionID, "recipientSessionId": ChildSession, "content": content}
	for _, step := range []func() error{
		func() error {
			return a.update("subagent_update", object{
				"sessionId": ChildSession, "title": "Counter", "description": "Counts", "capabilities": object{"cancel": object{}}, "state": object{"state": "running"},
			})
		},
		func() error {
			outgoing := object{"recipientMessageId": "launch-1"}
			for key, value := range message {
				outgoing[key] = value
			}
			return a.update("session_message", outgoing)
		},
		func() error { return a.childUpdate("session_message", message) },
		func() error { return a.childUpdate("usage_update", object{"used": 7, "size": 100}) },
		func() error { return a.childUpdate("config_option_update", object{"configOptions": a.options()[:1]}) },
		func() error {
			return a.childUpdate("tool_call", object{"toolCallId": "list-1", "title": "ls", "kind": "execute", "status": "pending"})
		},
	} {
		if err := step(); err != nil {
			return "", err
		}
	}
	granted, err := a.request("session/request_permission", object{
		"sessionId": ChildSession, "toolCall": object{"toolCallId": "list-1", "title": "ls"},
		"options": []object{{"optionId": "allow", "name": "Allow", "kind": "allow_once"}},
	})
	if err != nil {
		return "", err
	}
	if err := a.childUpdate("agent_message_chunk", object{"content": object{"type": "text", "text": "allowed " + string(granted.Result)}}); err != nil {
		return "", err
	}
	for {
		m, err := a.read()
		if err != nil {
			return "", err
		}
		if m.Method != "session/cancel" {
			if err := a.handle(m); err != nil {
				return "", err
			}
			continue
		}
		if !strings.Contains(string(m.Params), ChildSession) {
			return "", fmt.Errorf("cancelled %s", m.Params)
		}
		if err := a.update("subagent_update", object{
			"sessionId": ChildSession, "title": nil, "capabilities": nil, "state": object{"state": "idle", "stopReason": "cancelled"},
		}); err != nil {
			return "", err
		}
		return "end_turn", a.say("the child stopped")
	}
}
