# X1: Codex Adapter (main path)

X1 makes a Codex thread controllable on macOS along the main path: spawn, hooks bind, the first prompt is acked, the turn ends, `send`, `stop`, `resume`. It reuses the Claude adapter's decisions and code paths (`docs/design/c1-claude-adapter.md`): the decoder seam, panic recovery (C1 D7), card resolution (C1 D15), `stop_settle` readiness, and the ancestry binding of `docs/design/hook-ingest.md` §2.5. Payloads and Codex behaviour come from the captures in `fixtures/codex/0.172.0/` (README: cases, fields, findings).

## 1. Acceptance criteria

Each criterion is checked with real Codex 0.172.0 on macOS through the CLI only (`spawn`, `send`, `wait`, `stop`, `resume`, `inspect`, `key`, `ready`), in a git folder under a scratch directory, on a host whose only untrusted Codex hooks are Chaldea's before the first check (§5, Q1).

| ID | Criterion | Real check |
|---|---|---|
| X1-1 | When `chaldea spawn --agent codex --prompt` runs in a trusted folder with Chaldea's hooks trusted, Codex shall bind the launch on its `SessionStart`, the prompt shall end `acked`, and after the turn the thread shall be `idle` with the assistant's text. (P-2) | `spawn --prompt`; `wait`; `inspect --json`: `session_bound`, input `acked`, `readiness_observed` (`stop_settle`), `assistant_message`. |
| X1-2 | When Chaldea's hooks were trusted once, later launches, in any folder and on `resume`, shall deliver them with no review dialog. (P-2) | Three launches (same folder, new folder, `resume`): `inspect` screen shows no `Hooks need review`; each binds. |
| X1-3 | When a prompt with Japanese, emoji, a decomposed mark, and a newline is sent, Codex shall record it equal to the expected form and the input shall end `acked`. (P-6) | `send`; `wait`; `inspect --json`: `acked`; the `UserPromptSubmit` prompt equals `prompt_matches`'s form. |
| X1-4 | When Codex asks for an approval, the thread shall show a card, the key shall reach Codex, and the card shall close once the call ran. (P-16) | A shell call outside the workspace; `inspect`: card open, turn `awaiting_approval`; `key --approval <id> enter`; `inspect`: card `ran`, turn `running`, then `idle`. |
| X1-5 | If a key answers a startup dialog after the positional prompt was dispatched, then that prompt shall end `unconfirmed` and never be written again. (P-15, P-12) | Spawn in an untrusted folder; `key enter` on the folder dialog; `inspect`: one `unconfirmed`, no second write. |
| X1-6 | When `chaldea resume --prompt` runs after a confirmed stop, Codex shall resume the same session, bind it, and ack the prompt, including a prompt starting with `--`. (P-18) | `stop` (`death_confirmed`); `resume --prompt="--version …"`; `inspect --json`: same `session_id`, `acked`. P-18's daemon-kill path follows mvp §6.1 unchanged. |
| X1-7 | When `chaldea stop` runs, no process of the Codex tree shall be alive 5 s later. (P-3) | `stop`: `confirmed_within_deadline: true`; `ps` of the launch pid. |

## 2. Decisions

| ID | Decision | Rejected |
|---|---|---|
| D1 | **Public** Codex argv: `[resume] --no-daemon [Windows flag] <hooks> [<session>] [-- <prompt>]`, where `<hooks>` is seven `-c hooks.<Event>=[{hooks=[{type="command",command="<cmd>",timeout=<t>}]}]` in the order `SessionStart`, `UserPromptSubmit`, `Stop`, `PermissionRequest`, `PreToolUse`, `PostToolUse`, `Interrupt`; `<t>` is 10, and 3 for `Interrupt` (Codex clamps it to 3 s, and the trust hash covers the clamped value). `<cmd>` is `claude_hook_command`'s macOS form with `codex` (`'<emitter>' hook-emit codex`), written as a TOML basic string (`"` and `\` escaped). Per-session values stay in the environment (`CHALDEA_HOOK_URL`, `CHALDEA_HOOK_TOKEN`, `CHALDEA_THREAD_ID`). Windows uses the same argv; its command form is X2's check. | A file per launch (`-c` needs none); per-session values in the command (every launch would need a new review). |
| D2 | Chaldea writes nothing under `~/.codex`. The owner trusts the seven hooks once in Codex's own `Hooks need review` dialog; Codex stores the trust in `config.toml` (`hooks.state`, keyed by `<session-flags>` and the event, independent of the folder). | Writing `hooks.state` (Codex's format and hash are its own). |
| D3 | `CodexDecoder` (below) replaces `NoDecoder` in `Decoders::mvp`. | Sharing `ClaudeDecoder` (the turn key, `Interrupt`, and assistant text differ). |
| D4 | Assistant text is `Stop.last_assistant_message` when it is a string; otherwise no `assistant_message`. | The transcript fallback of mvp §2.7: no capture had a null message, and `Stop` fires before the rollout's `task_complete`, so a read at `Stop` needs a tailer. It waits for a real null. |
| D5 | A `PermissionRequest`'s card input is its `tool_input` without the top-level `description` key, so C1 D15's equality with the call's `PostToolUse` resolves the card `ran`. | Keeping it (the card would close only at `Stop`, the turn shown `awaiting_approval` while the call runs). |
| D6 | Binding, resume argv, readiness, ack, and the positional first prompt stay as built: the captures show the ancestry rule binds, `resume` keeps the session, the `--` boundary holds, and both prompt paths are recorded as `prompt_matches` expects. | — |

### CodexDecoder

`parse` is pure and runs under `lifecycle::recoverable` (C1 D7). `turn_ref` is the payload's `turn_id`. A registered hook missing a field its fact needs is `schema_mismatch`; any other hook is `Other`.

| Hook | Fact | Event |
|---|---|---|
| `SessionStart` | `SessionStart` | — |
| `UserPromptSubmit` | `PromptSubmitted` (`prompt`) | — |
| `Stop` | `Stop` | `assistant_message` (D4) |
| `Interrupt` | `Interrupt` | — |
| `PermissionRequest` | `CardOpened` (D5) | — |
| `PreToolUse` | `Other` | `tool_activity` `started` |
| `PostToolUse` | `CardEvidence` | `tool_activity` `completed` (`tool_response` as output) |

## 3. Out of scope

- `win_keys` paste through the terminal view, the Windows command form, and the Windows real host: X2.
- Upgrade-stall detection, recording the CLI version with trust state, and Codex's `cli_version` (it stays `null`; nothing on the main path reads it).
- The owner's own untrusted hooks (§5, Q1).
- The events 0.172.0 adds (`PreCompact`, `PostCompact`, `SessionEnd`, `SubagentStart`, `SubagentStop`, `PreModelRequest`, `PostModelRequest`): adding one later costs one review of that hook only, since trust is keyed per event.
- Transcript tailing (D4).

## 4. Plan layer

| Claim | Test |
|---|---|
| D1's argv, byte for byte, for fresh and resume launches, with and without a prompt, on both OS rows; the hook arguments are identical across launches. | `core::launch` unit tests (goldens). |
| A `<cmd>` with `"`, `\`, `'`, and a space parses back from the `-c` value to the same command. | `core::launch` unit test with a TOML parser. |
| Every fixture decodes to its meta's `fact` and `events`; fixtures stay scrubbed and each body has its meta. | `send/tests/codex.rs`, C1's `fixtures_decode` and `fixture_hygiene` run over `fixtures/codex/<version>/`. |
| A decoder panic keeps the body as `raw_unknown` `schema_mismatch`. | The C1 test with `CodexDecoder`'s parser. |
| Each fixture prompt matches its `sent` text under `prompt_matches` (Codex paste and positional). | `core/tests/input_encode.rs` cases from the fixtures. |
| The fixture sequences, posted in order to a spawned Codex launch with `Decoders::mvp()`: bind, positional prompt `acked`, `Stop` then readiness after the settle, `assistant_message` stored; the permission case opens a card and resolves it `ran`; `Interrupt` sets the turn `unknown`; the resume case binds the same session. | The supervisor send rig (`send/tests`), which already spawns Codex launches and posts hooks. |

## 5. Risks and open question

| Risk | Detection | Limit |
|---|---|---|
| A changed emitter path (a Chaldea upgrade to a new install path) changes `<cmd>`, so Codex asks for review again and the launch stays unbound. | `session_start_timeout`; the screen. | The owner trusts again; a stable emitter path is a later, additive fix. |
| A Codex upgrade flips trust (`openai/codex#58011`). | Same. | Same; detection is out (§3). |
| The launch on which the owner first trusts the hooks may send none (trust given after the turn started). | `session_start_timeout`. | Stop and spawn again. |
| Any untrusted hook raises `Hooks need review` on every launch; the positional prompt waits, and the key that clears it makes that prompt `unconfirmed`. | `startup_stall` or `session_start_timeout`; X1-5. | Never resent; the owner resolves it. |
| A user `Stop` hook blocks after the settle (`stop_settle`'s known race). | An `unconfirmed` input. | Never resent. |

**Q1 (owner).** The capture host's `~/.codex/hooks.json` has an untrusted `SessionStart` hook, so every Codex launch there stops at `Hooks need review` and X1-1, X1-2, X1-6 cannot pass as written. Before the M2 checks, the owner either trusts or removes that hook, or runs the checks with that dialog skipped by Esc and the first prompt accepted as `unconfirmed`.

## 6. Slices

One PR, under ~600 lines of non-test code: D1 in `core::launch` (argv and command string); `CodexDecoder` in `daemon/src/supervisor/send/codex.rs` and its wiring in `Decoders::mvp`; the tests of §4; the mvp §2.7 rows updated (hook timeouts, assistant text, resume and `--` verified).
