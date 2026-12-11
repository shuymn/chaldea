# Claude Code 2.1.333 background-subagent fixtures

Captured on macOS from a real `claude` 2.1.333 launched by a daemon built from this repository,
with the daemon's `claude-settings.json` in place and its decoder on. Each hook body is the stdin
of an extra command hook that the capture folder's `.claude/settings.json` added for every event,
so the bodies are the bytes Claude sent. The same folder pre-approved `Bash(sleep:*)`; no
permission dialog opened. Paths are scrubbed as in `../2.1.331/README.md`: the workspace is
`/work/sbg-ws` (`/work/mt-ws` for the `mid-turn-*` cases), the home directory `/work/profile`,
Claude's temporary directory `/work/tmp/claude/`.

Each case is an excerpt of one launch's hooks in receipt order, numbered per event within the
case; the metas follow `../2.1.331/README.md` (`fact`, `events`, `route`, `subagent_tool`, and
for a `UserPromptSubmit`, `sent` and `expected_prompt`). The thread events named below are those
of the daemon the captures ran under: before `docs/design/c1-claude-adapter.md` D19 for the
background-subagent cases, and after D19 but before D20 for the `mid-turn-*` cases, which ran in
`permission_mode` `auto`, once each. In those three the opening prompt was the first prompt of
`spawn --prompt`, sent by the daemon.

## Cases

| Case | What was done | Hooks kept, in receipt order | Thread events |
|---|---|---|---|
| `background-subagent` | spawn with a prompt that starts one background subagent running `date` 40 times as separate Bash calls, then ends the turn; `send` 9 s after the `Stop` | `UserPromptSubmit`, `PreToolUse` and `PostToolUse` (Agent), `Stop`, the subagent's first `PreToolUse` and `PostToolUse` (Bash, 0.7 s after the `Stop`), its last (`SubagentHandback`), then `UserPromptSubmit` (`<agent-message>`), `Stop` | `turn_stopped` to `unknown` with no `readiness_observed`; the sent input stayed `queued` 17 s, until the completion turn's `Stop` settled |
| `send-during-subagent` | the same with 60 calls; after the `Stop`, `ready`, then `send` of `Reply with exactly the word pong.` | `Stop`, the subagent's `PreToolUse` and `PostToolUse`, the sent prompt's `UserPromptSubmit`, the subagent's `PreToolUse` and `PostToolUse` during that turn, its `Stop`, the subagent's next `PreToolUse` | the prompt written while the subagent ran: `acked` (`ack_attributed`), its turn `running` then `unknown`, again with no `readiness_observed`; a second `send` raised `input_gate_timeout` after 60 s and was written after the completion turn settled |
| `subagent-idle-completion` | spawn with a prompt that starts one background subagent running `sleep 90`; the capture host refused a foreground `sleep 90`, so the subagent ran it in the background and stopped | `Stop`, the subagent's `PreToolUse` and `PostToolUse` (Bash, 4.1 s after the `Stop`), `UserPromptSubmit` (`<task-notification>`), `Stop` | the `Stop` settled (no hook within 2 s), the turn `idle`; the subagent's hooks changed nothing; the notification started a turn `idle` to `running` with no input (`input_id` null), which settled after its `Stop` |
| `mid-turn-task-notification` | a background `sleep 10`, then 8 foreground `sleep 5` calls; the shell finished during the third | `UserPromptSubmit` (sent), the `PostToolUse` just before the notification, `UserPromptSubmit` (`<task-notification>`, 42 ms after that `PostToolUse`), the next `PreToolUse`, `Stop` (42 s later) | the opening prompt `acked`; the notification a second `user_message` with no input; after the `Stop` the turn stayed `unknown` with no `readiness_observed` |
| `mid-turn-agent-message` | a background subagent running `date` once, then 8 foreground `sleep 5` calls | `UserPromptSubmit` (sent), `UserPromptSubmit` (`<agent-message>`, 42 ms after a main `PostToolUse`), `Stop` (49 s later) | as `mid-turn-task-notification` |
| `mid-turn-typed` | 8 foreground `sleep 5` calls; after the second `PostToolUse`, `chaldea key` typed `say pong too` and Enter | `UserPromptSubmit` (sent), `UserPromptSubmit` (`say pong too`, about 30 ms after the key's write, while the screen showed it queued; Claude took it in at a later tool result), `Stop` (44 s later) | the key's `human_write`; then as `mid-turn-task-notification` |

## Findings

- **Which hooks are a subagent's**: in these captures (2.1.333 here, and 2.1.331's `subagent`
  case, whose subagent also fired a `PermissionRequest`), every `PreToolUse` and `PostToolUse` a
  subagent fired carried `agent_id` (the `agentId` of the Agent call's `tool_response`) and
  `agent_type` (`general-purpose` here); the main session's hooks carried neither. A subagent's
  hooks carry the `prompt_id` of the main session's latest prompt: in `send-during-subagent` its
  hooks during and after the sent prompt's turn carry that turn's id, so `prompt_id` does not
  tell them apart.
- **Order**: the Agent call's `PostToolUse` (`isAsync`) and the main `Stop` come first; the
  subagent's own hooks follow at any time, also within the settle interval after the `Stop` and
  during later main turns.
- **`Stop`**: carries `background_tasks`, each with `id`, `type` (`subagent`, `shell`), `status`
  (`running`), `description`, and for a subagent `agent_type`.
- **Completion**: the main session starts a turn of its own with a `UserPromptSubmit` that no
  input sent: `<task-notification>` when the subagent stops (also when it stops waiting on its own
  background work, as in `subagent-idle-completion`), or `<agent-message from="<agent_id>">` when
  the subagent calls `SubagentHandback`.
- **Unregistered events**: `SubagentStart` (`agent_id`, `agent_type`, `prompt_id`) and
  `SubagentStop` (also `agent_transcript_path`, `last_assistant_message`, `background_tasks`,
  `stop_hook_active`) are not among the daemon's hook events and are not kept here. Each main
  `Stop` was followed by a `SubagentStop` with an empty `agent_type` from an agent that fires no
  tool hooks.
- **Input during a subagent**: Claude accepted a bracketed-paste prompt and Return while a
  background subagent ran; the prompt was recorded
  once, as sent.
- **Prompts taken in mid-turn**: a `<task-notification>`, an `<agent-message>`, and a prompt typed
  in the terminal, taken in while the turn ran, each fired a `UserPromptSubmit` with the running
  turn's `prompt_id`; the turn's later main-session hooks and its one `Stop` carried the same id.
  The notification and the hand-back fired theirs when Claude took them in; the typed prompt's
  fired when Claude queued it. No other field of the prompt hook tells them apart.
