# X1: Codex Adapter (main path)

X1 makes a Codex thread controllable on macOS along the main path: spawn, hooks bind, the first prompt is acked, the turn ends, `send`, `stop`, `resume`. It reuses the Claude paths (`docs/design/c1-claude-adapter.md`: decoder seam, C1 D7, C1 D15, `stop_settle`) and the ancestry binding (`docs/design/hook-ingest.md` §2.5). Payloads and Codex behaviour come from the captures in `fixtures/codex/0.172.0/` (README: cases, fields, findings).

## 1. Acceptance criteria

Each criterion is checked with real Codex 0.172.0 on macOS through the CLI only, in git folders under a scratch directory. **Prerequisite:** every hook Codex reviews on the host is trusted before the checks (the owner's own hooks by the owner, Chaldea's seven once, D2), and the daemon resolves `codex` to a launcher that keeps the native binary at the launch pid (§5). "History" is `inspect --json`'s `recent_events`.

| ID | Criterion | Real check |
|---|---|---|
| X1-1 | When `chaldea spawn --agent codex --prompt` asking for a short reply runs in a trusted folder, Codex shall bind the launch on its `SessionStart`, the prompt shall end `acked`, and after the turn the thread shall be `idle` with the assistant's text. (P-2) | `spawn --prompt`; `wait --input <input_id>`; history: `session_bound` for the launch, `input_state_changed` to `acked`, `readiness_observed` (`stop_settled`), an `assistant_message` of that turn equal to the reply Codex displayed; turn `idle`. |
| X1-2 | When Chaldea's hooks were trusted once, later launches in folders Codex trusts and on `resume` shall deliver them with no review dialog. (P-2) | Three launches (same folder, another folder Codex already trusts, `resume`), zero `key` calls: each binds (`session_bound` for its launch id) and its prompt ends `acked`. |
| X1-3 | When a prompt with Japanese, emoji, a decomposed mark, and a newline is sent, Codex shall record it equal to the expected form and the input shall end `acked`. (P-6) | On X1-1's launch, without `ready`: `send`; `wait --input <input_id>`; history: `user_message.prompt` equals `prompt_matches`'s form, `input_state_changed` to `acked` for that id. |
| X1-4 | When Codex asks for an approval, the thread shall show a card, the key shall reach Codex, and the card shall close as `ran` once the call ran. (P-16) | A write outside the workspace (the captured case); `inspect`: card open; `key --approval <id> enter`; `wait --until idle`; history: `approval_resolved` for that card with outcome `ran`, before the turn's `stop_settled`. |
| X1-6 | When `chaldea resume --prompt` runs after a confirmed stop, Codex shall resume the same session, bind it, and ack the prompt, including a prompt starting with `--`. | `stop` (`death_confirmed`); `resume --prompt="--version …"`; `wait --input <input_id>`; history: `session_bound` with the launch id `resume` returned and the previous session id, `acked` for the new input id, `user_message.prompt` starting with `--version`. |
| X1-7 | When `chaldea stop` runs, no process of the Codex tree, MCP servers included, shall be alive 5 s later, and an unrelated process shall survive. (P-3) | P-3's method: an MCP witness attested under the launch before `stop` (P-2 containment) and an unrelated process; `stop`: `confirmed_within_deadline: true`; then the witness is dead and the unrelated process alive. |

## 2. Decisions

| ID | Decision | Rejected |
|---|---|---|
| D1 | **Public** Codex argv: `[resume] --no-daemon <hooks> [-c tui.disable_paste_burst=true] [<session>] [-- <prompt>]`, the `-c` pair on Windows only, where `<hooks>` is seven `-c hooks.<Event>=[{hooks=[{type="command",command="<cmd>",timeout=<t>}]}]` in the order `SessionStart`, `UserPromptSubmit`, `Stop`, `PermissionRequest`, `PreToolUse`, `PostToolUse`, `Interrupt`; `<t>` is 10, and 3 for `Interrupt` (Codex clamps it to 3 s, and the trust hash covers the clamped value). `<cmd>` is `<emitter> hook-emit codex` quoted as in `claude_hook_command`, written as a TOML basic string (`"` and `\` escaped): on macOS `'<emitter>' hook-emit codex`, the path POSIX-quoted; on Windows `& '<emitter>' hook-emit codex`, the path single-quoted for PowerShell with `'` and U+2018–U+201B doubled. Codex runs a hook as its environment shell with the command as one argument; on Windows that shell is PowerShell (pwsh, else Windows PowerShell), run as `<shell> -NoProfile -Command <cmd>` (Codex rust-v0.172.0 `core/src/session/mod.rs:6351-6383`, `core/src/shell.rs:34-43`, `shell-command/src/shell_detect.rs:359-366`). Codex finding PowerShell is a prerequisite (§5). Its trust hash covers the resolved command and the timeout (`hooks/src/engine/discovery.rs:985-1009`), so `<cmd>` stays byte-stable for one emitter path. PowerShell turns a nonzero native exit status into 1, which loses nothing: `chaldea hook-emit` always exits 0. The capture put `<hooks>` before `--no-daemon`; the §4 argv goldens check D1's order. Per-session values stay in the environment (`CHALDEA_HOOK_URL`, `CHALDEA_HOOK_TOKEN`, `CHALDEA_THREAD_ID`). | Per-session values in the command (each launch would need a review). |
| D2 | Chaldea writes nothing under `~/.codex`. The owner trusts the seven hooks once in Codex's own `Hooks need review` dialog; Codex stores the trust in `config.toml` (`hooks.state`, keyed by `<session-flags>` and the event, independent of the folder). | Writing `hooks.state` (Codex's format and hash are its own). |
| D3 | `CodexDecoder` (below) is Codex's decoder in `Decoders::mvp`. | Sharing `ClaudeDecoder` (turn key, `Interrupt`, assistant text differ). |
| D4 | Assistant text is `Stop.last_assistant_message` when it is a string; otherwise no `assistant_message`. | A transcript fallback: no capture had a null, and `Stop` precedes the rollout's `task_complete`, so it needs a tailer. |
| D5 | A `PermissionRequest`'s card input is its `tool_input` without the top-level `description` key, so C1 D15's equality with the call's `PostToolUse` resolves the card `ran`. | Keeping it (the card would stay open until `Stop`). |
| D6 | Binding, resume argv, readiness, ack, and the positional first prompt stay as built: the captures show binding, resume, and prompt forms; ack and readiness rest on existing supervisor paths, checked by X1-1 and X1-3. | — |

### CodexDecoder

`parse` is pure and runs under `lifecycle::recoverable` (C1 D7). `turn_ref` is the payload's `turn_id`; `SessionStart` has none. A registered hook missing a field its fact needs is `schema_mismatch`; any other hook is `Other`.

| Hook | Fact | Event |
|---|---|---|
| `SessionStart` | `SessionStart` | — |
| `UserPromptSubmit` | `PromptSubmitted` (`prompt`) | — |
| `Stop` | `Stop` | `assistant_message` (D4) |
| `Interrupt` | `Interrupt` | — |
| `PermissionRequest` | `CardOpened` (D5; `correlation: None`, no `tool_use_id`) | — |
| `PreToolUse` | `Other` | `tool_activity` `started` |
| `PostToolUse` | `CardEvidence` (with a string `tool_use_id`) | `tool_activity` `completed`, output `tool_response` as JSON (a string, `""` included, or an object, as an MCP call's) |

## 3. Out of scope

- `win_keys` paste through the terminal view and the Windows real host: X2.
- Startup dialogs (P-12, P-15) run in the M2 dogfooding checklist (mvp §6.1), not as X1 acceptance.
- Upgrade-triggered `startup_stall` detection, recording the CLI version with trust state, and Codex's `cli_version` (it stays `null`; nothing on the main path reads it): deferred.
- The events 0.172.0 adds (`PreCompact`, `PostCompact`, `SessionEnd`, `SubagentStart`, `SubagentStop`, `PreModelRequest`, `PostModelRequest`) (trust is per event, so adding one later costs one review).
- Transcript tailing (D4).

## 4. Plan layer

| Claim | Test |
|---|---|
| D1's argv, byte for byte, for fresh and resume launches, with and without a prompt, on macOS and Windows; the hook arguments are identical across launches. | `core::launch` unit tests (goldens). |
| Every fixture decodes to its meta's `fact` and `events`; fixtures stay scrubbed, each body has its meta, and prompts come from the Codex corpus. | `send/tests/codex.rs`: C1's `fixtures_decode` and `fixture_hygiene` over `fixtures/codex/<version>/`, their helpers taught `Interrupt`, `assistant_message`, the Codex hook list, and the Codex prompt corpus. |
| A missing required field is `schema_mismatch`, an unregistered hook `Other`, and a `Stop` with a null `last_assistant_message` gives `Stop` and no event. | Unit cases, as C1's `malformed_hooks`. |
| A decoder panic keeps the body as `raw_unknown` `schema_mismatch`. | The C1 panic test, injected through the Codex decoder slot. |
| Each fixture's recorded `prompt` matches its `sent` text under `prompt_matches` with the case's encoding (positional or Codex paste). | `core/tests/input_encode.rs` cases from the fixtures. |
| With `Decoders::mvp()` on a spawned Codex launch of a macOS-mapped rig: the `plain-turn` hooks bind, ack the positional prompt, and give readiness after the settle and the `assistant_message`; then a `send` after `stop_settled`, its fake PTY write awaited, and the `send-ja` hooks ack that input; the permission case opens a card and resolves it `ran`; `Interrupt` sets the turn `unknown`. | The supervisor send rig (`send/tests`), which spawns Codex launches. |
| On a macOS-mapped rig, a `resume --prompt` launch's actual argv carries the previous session id and `-- <prompt>`; the `resume` hooks then bind that session and ack the new positional input. | The same rig. |

## 5. Risks

| Risk | Detection | Limit |
|---|---|---|
| `codex` resolves to a launcher that leaves another process at the launch pid (the npm launcher under a Node without `process.execve`); ancestry then rejects the `SessionStart`. | `foreign_session`; `session_start_timeout`. | Prerequisite of §1: the native binary or a pid-keeping launcher on the daemon's `PATH`; on Windows the daemon resolves the npm shim to the native binary (`docs/design/x2a-windows-spawn.md` D2). |
| A new emitter path (a Chaldea upgrade) or a Codex upgrade (`openai/codex#58011`) voids the trust: Codex asks for review again. | `session_start_timeout`; the screen. | The owner trusts again; a stable emitter path is a later, additive fix. |
| On Windows, Codex runs hooks through `cmd.exe` when it finds no PowerShell (`cmd.exe /c`, `shell-command/src/shell_detect.rs:328-333,364-365`) or has no environment shell (`%COMSPEC% /C`, `hooks/src/engine/command_runner.rs:454-472`); `cmd.exe` rejects the PowerShell `<cmd>`. | Every hook fails; `session_start_timeout`. | Not handled: PowerShell, which every supported Windows has, is a prerequisite. |
| The launch on which the owner first trusts the hooks may send none (trust given after the turn started). | `session_start_timeout`. | Stop and spawn again. |
| An untrusted hook raises `Hooks need review` on every launch; the key that clears it makes the positional prompt `unconfirmed`. | `session_start_timeout`. | Never resent; the owner resolves it. |

## 6. Slices

One PR, under ~600 lines of non-test code: D1 in `core::launch`, with the emitter path plumbed as `LaunchInput` and `SupervisorConfig` fields taken from `current_exe()` where `SupervisorComponents` builds Claude's settings; `CodexDecoder` in `daemon/src/supervisor/send/codex.rs` and its wiring in `Decoders::mvp`; the tests of §4.
