# Antigravity CLI 1.5.27 hook and transcript fixtures

Captured on macOS from a real `agy` 1.5.27 (native arm64 binary installed by mise) run in a PTY
by a capture driver, not by the daemon: no Chaldea release supported `agy` yet. Each hook ran a gated command
like the entry of `docs/design/a1-agy-adapter.md` D1 from a `hooks.json` in a workspace added
with `--add-dir`; its emitter was a script that saved its stdin, its parent chain, and the names
of its environment variables (`prompt-prefixes` used D1's form with that script as the pinned
path). Each `<Event>-<n>.json` is one hook's stdin,
numbered per event in receipt order within its case. Paths are scrubbed: the workspace is
`/work/a1-ws`, the added hook directory `/work/a1-hooks`, the home directory `/work/profile`, and
the owner's user name in command output `owner`. The session-scoped setting
`--settings '{"trustedWorkspaces":[<workspace>,<hook directory>]}'` kept the folder trust dialog
away.

Each `<Event>-<n>.meta.json` uses the keys of `fixtures/claude/2.1.331/README.md`: `fact` and
`events` are what the A1 decoder gives (`docs/design/a1-agy-adapter.md` "AgyDecoder"), and
`route` is how the A1 routing takes the hook (`bind` or `interpret`). A `PreInvocation` with `invocationNum` 0
carries `sent` (the text the driver sent) and `expected_prompt` (the recorded `lastUserInput`,
literally). Only what the A1 emitter forwards is kept as bodies: `SessionStart`, `Stop`, and
`PreInvocation` with `invocationNum` 0; the others are described below.

`<case>/transcript.jsonl` is an excerpt of `transcript_full.jsonl` (the hooks' `transcriptPath`):
whole lines of the case's turns, scrubbed like the hooks, written back as compact JSON.
`transcript.meta.json` holds the number of lines and the events the A1 tailer stores from them:
one `assistant_message` per `PLANNER_RESPONSE` line with a string `content` (`occurred_at` its
second-precision `created_at` written with `.000Z`); every other line here is a recognised skip
form.

## Cases

| Case | What was done | Registered hooks, in receipt order |
|---|---|---|
| `plain-turn` | launch with `-i <prompt>` (Japanese, emoji with ZWJ) | `SessionStart`, `PreInvocation` (0), `Stop` |
| `send-ja` | a bracketed paste with a decomposed mark, an emoji, LF, and TAB, then CR | `PreInvocation` (0), `Stop` |
| `tool-call` | a prompt that made the model run `ls -la` twice (no approval in `auto` mode) | `PreInvocation` (0; 1 and 2 not kept), `Stop` |
| `resume` | `/quit`, then `agy --conversation <id> -i "--version …"`, then a paste | `PreInvocation` (0), `Stop`, `PreInvocation` (0), `Stop` |
| `prompt-forms` | `-i` with TAB, CRLF, and a decomposed mark; then a paste with leading and trailing whitespace and CRLF | `SessionStart`, `PreInvocation` (0), `Stop`, `PreInvocation` (0), `Stop` |
| `prompt-prefixes` | a launch without a prompt, then pastes starting with `/` (no such command) and `!`, Esc during the `!` turn, then a plain paste | `SessionStart`, `PreInvocation` (0), `Stop`, `PreInvocation` (0; 1 not kept), `PreInvocation` (0), `Stop` |

## Payload fields

Every hook carries `conversationId`, `rootConversationId` (equal to it here), `transcriptPath`
(`<home>/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`),
`artifactDirectoryPath`, `workspacePaths`, `cwd` (the agent's working directory), `modelName`,
`hookEventName`, and `lastUserInput` (the latest prompt as agy recorded it, on every event of the
turn). Keys are camelCase.

| Event | Other fields seen |
|---|---|
| `SessionStart` | none |
| `PreInvocation`, `PostInvocation` | `invocationNum` (0 at a turn's first model call, then 1, 2, … after tool results), `initialNumSteps` |
| `Stop` | `terminationReason` (`NO_TOOL_CALL` in every capture), `fullyIdle` (`true`), `continuationActive` (`false`), `executionNum` (0), `error` (`""`); **no assistant text** |
| `PreToolUse` | `toolCall` (`id`, `name` `run_command`, `args.CommandLine`), `stepIdx` |
| `PostToolUse` | as `PreToolUse`, plus `result` and `error` |

## Findings

- **Hook process**: the command runs under `/bin/sh` whose parent is the `agy` process the PTY
  started (the same pid for every hook of the launch), with the hook directory as its working
  directory. It inherits agy's environment plus `ANTIGRAVITY_CONVERSATION_ID`.
- **Order**: hooks run one at a time, each finishing before the next starts. On a fresh launch
  `SessionStart` comes at the first prompt (about 4 s after the `-i` launch), just before its
  `PreInvocation`; on `--conversation` no `SessionStart` comes, and the first hook is the
  prompt's `PreInvocation` with the same `conversationId`.
- **Turn**: each prompt gives `PreInvocation` (0) before the first model call, one more
  `PreInvocation`/`PostInvocation` pair per tool round, and one `Stop` at the end. No
  `UserPromptSubmit` exists in 1.5.27.
- **Prompt forms**: `-i <prompt>` is recorded byte-equal (TAB, CRLF, decomposed mark, ZWJ kept;
  a value starting with `--` is taken as the prompt). A bracketed paste is recorded with CRLF as
  LF, each TAB as four spaces, leading and trailing ASCII whitespace removed, decomposed marks
  kept. DECSET 2004 was on whenever the composer was shown.
- **Prefixes**: a paste starting with `/` (no such command) or `!` reached the model as a prompt
  (`PreInvocation` with it as `lastUserInput`); the model itself chose to run `echo` for the `!`
  one.
- **Esc during a turn**: no `Stop` followed; the next prompt's `PreInvocation` was the next hook.
- **Assistant text**: only the transcript has it, as `PLANNER_RESPONSE.content`; a resumed launch
  appends to the same file.
- **Approval card**: in `--mode accept-edits`, `touch` asked "Run this command?" with four
  options. The call's `PreToolUse` came before the dialog, nothing while it was open, and
  `PostToolUse` after Enter. No hook tells that a dialog is open or answered.
- **Gate**: with the gate unset and `CHALDEA_HOOK_URL`, `CHALDEA_HOOK_TOKEN`, and
  `CHALDEA_THREAD_ID` set (as in an `agy` run by another Chaldea thread), the command did nothing,
  every hook still ran (an ungated probe hook saw them), and the tool call ran.
- **Exit**: `/quit` then Enter ended `agy` with code 0.
- **`--settings`**: `agy --settings '{"hooks":{}}'` exits 1 with
  `Error: --settings: unknown setting "hooks"`.
