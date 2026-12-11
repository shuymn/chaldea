# Claude Code 2.1.341 mid-turn and queued prompt fixtures

Captured on macOS from a real `claude` 2.1.341 launched by a daemon built from this repository,
after `docs/design/c1-claude-adapter.md` D19 and before D20, with the daemon's
`claude-settings.json` in place and its decoder on, in `permission_mode` `auto`. Each hook body is
the stdin of an extra command hook that the capture folder's `.claude/settings.json` added for
every event, so the bodies are the bytes Claude sent. Paths are scrubbed as in
`../2.1.331/README.md`: the workspace is `/work/mt-ws`, the home directory `/work/profile`,
Claude's temporary directory `/work/tmp/claude/`.

Each case is an excerpt of one launch's hooks in receipt order, numbered per event within the
case; the metas follow `../2.1.331/README.md`. In every case the opening prompt was sent by the
daemon (the first prompt of `spawn --prompt`, or a `send` after the spawn) and acked by its
`UserPromptSubmit`. The thread events named below are those of the daemon the captures ran
under. Each case ran once, except where noted.

## Cases

| Case | What was done | Hooks kept, in receipt order | Thread events |
|---|---|---|---|
| `mid-turn-shell-notification` | a background `sleep 10`, then 8 foreground `sleep 5` calls; the shell finished during the third | `UserPromptSubmit` (sent), `UserPromptSubmit` (`<task-notification>`), `Stop` | the notification enqueued at 0 s and taken in, with its `UserPromptSubmit`, at the next tool result 3.4 s later; after the `Stop` the turn stayed `unknown` with no `readiness_observed` |
| `mid-turn-queued-typed` | `sleep 3`, then an essay of about 400 words with no tool calls; 5 s after the `PostToolUse`, while Claude was still thinking, `chaldea key` typed `run date once` and Enter | `UserPromptSubmit` (sent), `UserPromptSubmit` (`run date once`, fired at Enter with the running turn's `prompt_id`, the screen showing it queued), `Stop` (8 s later), the queued prompt's `PreToolUse` and `PostToolUse` (`date`), its `Stop` | Claude dequeued the typed prompt 23 ms after the first `Stop` and ran it as a turn with a new `prompt_id` and no `UserPromptSubmit` of its own; its first hook came 1.45 s after the first `Stop` |
| `queued-notification-after-stop` | a background `sleep 6`, then an essay of about 600 words with no tool calls; the notification was enqueued during the essay | `UserPromptSubmit` (sent), `Stop`, `UserPromptSubmit` (`<task-notification>`, a new `prompt_id`, 45 ms after the `Stop`), `Stop` | the first `Stop` set the turn `unknown`; the notification's turn ran; only its `Stop` settled |
| `queued-agent-message-after-stop` | opened by a `send`: a background subagent running `sleep 5` and calling `SubagentHandback`, then an essay of about 600 words with no tool calls; the hand-back was queued during the essay (two runs, the same shape; the first is kept) | `UserPromptSubmit` (sent), `Stop`, `UserPromptSubmit` (`<agent-message>`, a new `prompt_id`, 44 ms after the `Stop`), `Stop` | as `queued-notification-after-stop` |

## Findings

- **Taken in mid-turn**: a notification fired its `UserPromptSubmit` when Claude took it in, with
  the running turn's `prompt_id`, as on 2.1.333.
- **Typed while the turn runs**: the `UserPromptSubmit` fires at Enter, when Claude queues the
  prompt, with the running turn's `prompt_id`. When the turn ends before a tool result takes the
  prompt in, Claude runs it after the `Stop` as a turn of its own whose hooks carry a new
  `prompt_id`, with no `UserPromptSubmit`.
- **Queued during the final text**: a background shell's notification and a subagent's hand-back
  queued while Claude wrote its final text were dequeued after the `Stop` and started a turn of
  their own with a new `prompt_id` and their own `UserPromptSubmit`, 44–45 ms after the `Stop`. No
  run was hookless or reused the earlier id. After the hand-back's turn, the same subagent's
  `<task-notification>` was dequeued and written to the transcript with another new `promptId`,
  but no API request and no hook followed.
