# Codex CLI 0.172.0 hook fixtures

Captured on macOS from a real `codex` 0.172.0 (npm package, `codex-cli 0.172.0`) launched by
the daemon with no decoder (`NoDecoder`), so every hook was kept as `raw_unknown` with its exact
bytes. A shim named `codex`, first on the daemon's `PATH`, `exec`ed the real CLI with seven
session-flag hooks inserted after `resume` (when present) and before the daemon's arguments:

```text
-c hooks.<Event>=[{hooks=[{type="command",command="'<emitter>' hook-emit codex",timeout=10}]}]
```

for `SessionStart`, `UserPromptSubmit`, `Stop`, `PermissionRequest`, `PreToolUse`,
`PostToolUse`, `Interrupt`, in that order (`Interrupt` with `timeout=3` from the third launch
on; see Findings). The launch otherwise ran as the daemon builds it (`--no-daemon`, the
positional prompt after `--`). Each `<Event>-<n>.json` is one hook body exported from
`GET /api/events`, numbered per event in receipt order within its case. Paths are scrubbed: the
workspace is `/work/x1-ws`, the home directory `/work/profile`, the file the permission case
created outside the workspace `/work/x1-outside.txt` (prompt, tool input, and reply alike).

Each `<Event>-<n>.meta.json` uses the keys of `fixtures/claude/2.1.331/README.md`: `fact`,
`events`, `route`, and for a `UserPromptSubmit`, `sent` and `expected_prompt`. `fact` and
`events` are what the X1 decoder gives (`docs/design/x1-codex-adapter.md`): a `Stop` gives an
`assistant_message` event (`text`, `turn_ref`), and a `PermissionRequest`'s card input is its
`tool_input` without `description`. No transcript excerpt is kept: the X1 main path reads none.

## Cases

All cases ran in one folder, trusted through Codex's folder dialog in a first launch whose
hooks were not trusted yet (that launch sent no hook and is not a case).

| Case | What was done | Hooks, in receipt order |
|---|---|---|
| `plain-turn` | spawn with a positional Japanese and emoji prompt; the owner's own untrusted hook raised `Hooks need review`, skipped with Esc | `SessionStart` (`startup`), `UserPromptSubmit`, `Stop` |
| `send-ja` | `chaldea send` of a prompt with a decomposed mark, an emoji, and a LF (bracketed paste) | `UserPromptSubmit`, `Stop` |
| `permission-approved` | a shell call outside the workspace sandbox, the dialog answered with Enter (option 1) | `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Stop` |
| `interrupt` | a `sleep 30` request, Esc while the turn ran | `UserPromptSubmit`, `Interrupt`, then nothing |
| `resume` | the launch stopped, `chaldea resume --prompt "--version …"` (`codex resume --no-daemon <id> -- <prompt>`), the review dialog skipped with Esc | `SessionStart` (`resume`, same session), `UserPromptSubmit`, `Stop` |

## Payload fields

Every hook carries `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`,
`permission_mode`; every hook but `SessionStart` carries `turn_id`, equal across one turn's hooks.

| Event | Other fields seen |
|---|---|
| `SessionStart` | `source` (`startup`, `resume`) |
| `UserPromptSubmit` | `prompt` |
| `Stop` | `stop_hook_active` (`false` in every capture), `last_assistant_message` (a string in every capture) |
| `PreToolUse` | `tool_name` (`Bash`), `tool_input` (`command`), `tool_use_id` (`exec-<uuid>`) |
| `PermissionRequest` | `tool_name`, `tool_input` (`command` and `description`, the dialog's reason); **no `tool_use_id`** |
| `PostToolUse` | `tool_name`, `tool_input` (`command` only), `tool_response` (a string), `tool_use_id` |
| `Interrupt` | none |

## Findings

- **Session-flag hooks**: `-c hooks.<Event>=[…]` is accepted at the top level and after
  `resume`. The command runs through a shell: the POSIX-quoted emitter path worked. `session_id`
  is a UUIDv7; `transcript_path` is `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<session>.jsonl`.
- **Binding**: the launch bound on its `SessionStart` through the existing ancestry rule (no
  decoder involved), and `resume` bound the same session.
- **Trust**: new hooks raise `Hooks need review` (Review / Trust all / Continue without
  trusting). Trusting each of the seven under Review wrote
  `[hooks.state."/<session-flags>/config.toml:<snake_event>:0:0"] trusted_hash = "sha256:…"` to
  `~/.codex/config.toml`; nothing else was written there but each folder's
  `[projects."<dir>"] trust_level = "trusted"` and a UI counter. In later launches, in the same
  folder, in a new folder, and on `resume`, all seven ran without review.
- **Timeout**: Codex clamps an `Interrupt` hook's timeout to 3 s (an `Issues` line in the hooks
  panel). A launch with `timeout=3` for `Interrupt` needed no new review, so the trust hash
  covers the clamped value.
- **Foreign hook**: the capture host's `~/.codex/hooks.json` has an untrusted `SessionStart`
  hook. With it, every launch showed `Hooks need review` (`1 hook is new or changed`) and the
  positional prompt waited until Esc; the Chaldea hooks then ran. That Esc is a counted write
  after the positional prompt's dispatch, so that prompt ended `unconfirmed`.
- **First launch**: hooks reviewed after the first turn had started do not fire for it: the
  first launch's prompt ran while the review list was open, and no hook arrived.
- **Prompt forms**: the positional prompt and the bracketed paste were recorded byte-equal to the
  text sent: the decomposed mark kept (no NFC), LF kept, the paste's padding spaces trimmed.
- **`--` boundary**: a resume prompt starting with `--version` was taken as the prompt.
- **Interrupt**: an Esc during a turn sent `Interrupt` and no `Stop`; the transcript recorded
  `turn_aborted` (`interrupted`).
- **Permission card**: `PermissionRequest.tool_input` adds `description`, absent from the call's
  `PreToolUse` and `PostToolUse`; the approval was followed by `PostToolUse` and `Stop`.
