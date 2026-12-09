# A1: Antigravity CLI Adapter (main path)

A1 adds Antigravity CLI (`agy`) on macOS along X1's main path (`docs/design/x1-codex-adapter.md`), reusing its positional prompt and ancestry binding and C1's decoder seam and tailer. Evidence: `fixtures/agy/1.5.27/`.

## 1. Acceptance criteria

Real agy 1.5.27, macOS, CLI only. **Prerequisites:** the D1 entry is installed; agy trusts the folder; the daemon's `PATH` resolves `agy` to the native binary (§6). History: `inspect --json`.

| ID | Criterion | Real check |
|---|---|---|
| A1-1 | When `chaldea spawn --agent agy --prompt` with Japanese and emoji runs, agy shall bind the launch on its `SessionStart`, the prompt shall end `acked` recorded byte-equal, and after the turn the thread shall be `idle` with the assistant's text. | `spawn --prompt`; `wait --input <input_id>`; history: `session_bound` for the launch, `acked`, `user_message.prompt` equal to the text sent, `readiness_observed` (`stop_settled`), an `assistant_message` equal to the displayed reply; turn `idle`. |
| A1-2 | When a prompt with Japanese, emoji, a decomposed mark, LF, and TAB is sent, agy shall record it in D6's form and the input shall end `acked`. | On A1-1's launch: `send`; `wait --input <input_id>`; history: `user_message.prompt` equals D6's form, `acked`. |
| A1-3 | When `chaldea resume --prompt` runs after a confirmed stop, agy shall resume the same conversation, bind it, and ack the prompt, including one starting with `--`. | `stop` (`death_confirmed`); `resume --prompt="--version …"`; `wait --input <input_id>`; history: `session_bound` with the new launch and the previous session id, `acked`, `user_message.prompt` starting with `--version`, a new `assistant_message`. |
| A1-4 | While an `agy` that Chaldea did not launch as agy runs under a Chaldea thread, the D1 entry shall send nothing. | `spawn --agent claude --prompt "Run agy -p 'reply ok' and show its output"`; `wait --until idle`; that thread's history has no `raw_unknown`. |

## 2. Decisions

| ID | Decision | Rejected |
|---|---|---|
| D1 | **Public** hook injection: the owner adds the entry below to `~/.gemini/config/hooks.json` once. agy has no per-launch hook flag (`--settings` rejects `hooks`). Chaldea writes nothing under `~/.gemini` (as X1 D2). | `--add-dir <D>/.agents/hooks.json` (the lexically first workspace becomes the working directory; the agent can edit it); a checkout `.agents/hooks.json` (dirties it). |
| D2 | The gate is `CHALDEA_AGY_EMITTER`, set only in an agy launch's environment to the daemon's executable: unset, the command does nothing; set, it `exec`s that path as `hook-emit agy`, so `chaldea` need not be on `PATH`. Every launch scrubs inherited `CHALDEA_*` and only agy launches set it, so an `agy` run by a Claude thread, which inherits `CHALDEA_HOOK_URL` and `CHALDEA_HOOK_TOKEN`, stays silent (README "Gate"). An `agy` nested under an agy launch inherits it; ancestry refuses its hooks (`foreign_session`). | Gating on `CHALDEA_HOOK_URL` (agy hooks would reach the Claude launch); `chaldea` from `PATH`. |
| D3 | **Public** `Agent::Agy` (`agy`). Argv: fresh `[-i <prompt>]`; resume `--conversation <session> [-i <prompt>]`; `-i` takes the next argument whatever it starts with (captured with `--version …`). Env: X1's set plus `CHALDEA_AGY_EMITTER`; `ANTIGRAVITY_CONVERSATION_ID` (in agy's hook environment) joins `ENV_SCRUB`. A launch without a prompt is manual (mvp §8 D5): agy sends no hook before its first prompt. | Choosing the conversation id at launch (no flag). |
| D4 | Binding rule `Ancestry`. When `X-Chaldea-Agent` is `agy`, the hook head is read from `hookEventName`, `conversationId`, `transcriptPath`, and a `SessionStart` or a `PreInvocation` can bind. A fresh launch binds on `SessionStart` (sent at the first prompt); a resumed launch sends none and binds on its first `PreInvocation`, which carries the same `conversationId` from the same `agy` parent. **Public**: an agy exception to mvp §2.9's `SessionStart`-only binding. | `SessionStart` only (a resume never binds). |
| D5 | Assistant text: the C1 tailer, started for agy launches too, with an agy line parser: a `PLANNER_RESPONSE` with a string `content` is one `assistant_message` (`occurred_at` its `created_at`); another JSON object with a string `type` stores nothing; any other line is `raw_unknown`. A resume appends to the same file (C1-10 continuity). | Hooks (none carries the reply). |
| D6 | Input: one bracketed paste (agy sets DECSET 2004), CR after 300 ms. Expected forms: positional, the text byte-equal; paste, `trim(tab4(lf(t)))` (CRLF and CR to LF, TAB to four spaces, outer white space removed), marks and ZWJ kept. TAB is transformed, not refused: unlike Windows Codex (mvp §8 D6), it is no key here. | Codex's padded three pastes. |
| D7 | Counted writes `input`, `human`, `reply`: agy queries the terminal only at startup and exit. | — |
| D8 | Approval cards: **cannot**. A dialog sends no hook when it opens or is answered (`PreToolUse` before it, `PostToolUse` after the answer). The turn stays `running`; the owner answers in the terminal view. | A card from `PreToolUse` timing. |
| D9 | **Provisional**, outside §7 until the owner approves: `chaldea hook-entry agy` prints the entry; it writes nothing. | Installing it (a global write). |

### Hook entry

```json
{
  "chaldea": {
    "SessionStart": [{ "type": "command", "command": "[ -n \"$CHALDEA_AGY_EMITTER\" ] || exit 0; exec \"$CHALDEA_AGY_EMITTER\" hook-emit agy", "timeout": 10 }],
    "PreInvocation": [{ "type": "command", "command": "[ -n \"$CHALDEA_AGY_EMITTER\" ] || exit 0; exec \"$CHALDEA_AGY_EMITTER\" hook-emit agy", "timeout": 10 }],
    "Stop": [{ "type": "command", "command": "[ -n \"$CHALDEA_AGY_EMITTER\" ] || exit 0; exec \"$CHALDEA_AGY_EMITTER\" hook-emit agy", "timeout": 10 }]
  }
}
```

agy runs it with `sh -c`; both branches exit 0 with empty stdout, which agy takes as no decision. **Missing entry:** a prompted launch never binds and raises `session_start_timeout` after 20 s (ack window suspended), shown by `inspect` and the PWA while the screen shows agy answering; a manual launch's `send` ends at `input_gate_timeout`. **Removal:** delete the `chaldea` member, or set `"enabled": false` in it.

### AgyDecoder

As X1's; `turn_ref` is `None` (agy has no turn id).

| Hook | Fact |
|---|---|
| `SessionStart` | `SessionStart` |
| `PreInvocation`, `invocationNum` 0 | `PromptSubmitted` (`lastUserInput`) |
| `PreInvocation`, other | `Other` |
| `Stop` | `Stop` |

## 3. Capability column (mvp §2.7)

| Capability | agy (macOS) |
|---|---|
| Hook injection | **cannot** per launch; one global entry (D1, D2) |
| Hook events | `SessionStart`, `PreInvocation`, `Stop` |
| Session binding | ancestry (D4) |
| `readiness_evidence` | `stop_settle`; no hook before the first prompt |
| First prompt | `-i <prompt>`, byte-equal |
| Text encoding, submit | bracketed paste, D6's form; CR after 300 ms |
| Counted writes | D7 |
| Resume | `--conversation <id> [-i <prompt>]` |
| Assistant text | transcript (D5) |
| Approval cards (new row; Claude, Codex: `PermissionRequest`) | **cannot** (D8) |
| Startup landmines | folder trust dialog; self-update (§6) |
| Env scrub | adds `ANTIGRAVITY_CONVERSATION_ID` |
| Windows | **cannot** yet: agy runs hooks with `cmd /c` (x64 and arm64 builds exist), where D1's command fails open; unverified |

## 4. Out of scope

Windows; update handling beyond the variable; `PostInvocation` and tool hooks; interrupts (documented as `Stop` `USER_CANCELED`); a per-launch CLI version; the PWA spawn form.

## 5. Plan layer

| Claim | Test |
|---|---|
| D3's argv for fresh and resume, with and without a prompt; the gate only in agy launches; the scrub entry. | `core::launch` goldens. |
| The documented command exits 0 with empty stdout, gate unset and gate set to the built binary without a hook URL. | A macOS `cli` test via `sh -c`. |
| agy keys only under `X-Chaldea-Agent: agy`; an eligible `PreInvocation` binds an unbound agy launch, an ineligible one is `foreign_session`. | `hook::payload` units; route tests. |
| Fixtures decode to their metas; X1's hygiene, malformed, and panic claims hold for agy. | `send/tests/agy.rs`, as X1's. |
| Each fixture prompt matches its `sent` under `prompt_matches`. | `core/tests/input_encode.rs`. |
| Transcript excerpts give their metas' events. | `transcript` tests. |
| With an agy launch on a macOS-mapped rig: `plain-turn` binds, acks the positional prompt, and gives readiness; `send-ja` acks a `send`; a `resume --prompt` launch binds on its first `PreInvocation` and acks. | The supervisor send rig. |

## 6. Risks

| Risk | Detection | Limit |
|---|---|---|
| `agy` resolves to the mise shim, so another process holds the launch pid and ancestry refuses the hooks. | `session_start_timeout`. | Prerequisite: the install directory first on the daemon's `PATH`. |
| agy updates itself; with `AGY_CLI_DISABLE_AUTO_UPDATE=1` its updater still ran a check, so the variable's effect is unverified. | `agy --version`; fixture tests. | The launch env sets it; recapture per version. |
| A paste starting with `/` or `!` may run as a command (not captured). | No `PreInvocation`. | `unconfirmed`, never resent. |
| agy asks to review the global entry (not captured). | `session_start_timeout`. | The owner answers once. |

## 7. Slices

One PR, about 550 lines of non-test code: `Agent::Agy`, D3 in `core::launch`, the capability row and D6's encoder path, D4 in the hook head and routing, `AgyDecoder` in `Decoders`, D5's parser and tailer start, the mvp §2.7 and §2.9 edits, and §5's tests.
