# A1: Antigravity CLI Adapter (main path)

A1 adds `agy` on macOS along X1's main path (`docs/design/x1-codex-adapter.md`). agy's *conversation ID* is Chaldea's *session ID*. Evidence: `fixtures/agy/1.5.27/`.

## 1. Acceptance criteria

Real agy 1.5.27, macOS; history from `GET /api/events`. **Prerequisites:** D1's entry installed; agy trusts the folder; `agy` resolves to the native binary (§6).

| ID | Criterion | Real check |
|---|---|---|
| A1-1 | When `chaldea spawn --agent agy --prompt` with Japanese and emoji runs, the launch shall bind on `SessionStart`, the prompt end `acked` byte-equal, and the thread end `idle` with the assistant's text. | `spawn --prompt`; `wait --input`; history: `session_bound` (hook source), `acked`, `user_message.prompt` equal to the sent text, `readiness_observed` (`stop_settled`), an `assistant_message` (transcript source) equal to the displayed reply. |
| A1-2 | When a prompt with Japanese, emoji, a decomposed mark, LF, and TAB is sent, it shall be recorded in D6's form and end `acked`. | `send` on A1-1's launch; `wait --input`; history as A1-1. |
| A1-3 | When `chaldea resume --prompt` runs after a confirmed stop, the same conversation shall bind and the prompt, even one starting `--`, end `acked`. | `stop` (`death_confirmed`); `resume --prompt="--version …"`; `wait --input`; history: `session_bound` (new launch, previous session ID), `acked`, the prompt starting `--version`, one new `assistant_message`, no reply repeated. |
| A1-4 | While an `agy` Chaldea did not launch runs in a Claude thread or nested in an agy thread, the entry shall deliver nothing. | Each runs `agy --add-dir <probe> -p "reply ok"` with an ungated probe hook appending to `<probe>/ran`: the file lists hooks (positive control); the thread's later history has no `raw_unknown` or event from them. |

## 2. Decisions

| ID | Decision | Rejected |
|---|---|---|
| D1 | **Public** the owner adds the entry below to `~/.gemini/config/hooks.json` once, `<PINNED>` being the absolute path of a link they keep to the installed `chaldea` across upgrades (e.g. the install's `current/chaldea`). agy has no per-launch hook flag (README). Chaldea writes nothing under `~/.gemini`. | A checkout `.agents/hooks.json`; an executable named by the environment (any process could choose it). |
| D2 | **Gate and origin.** Launches scrub inherited `CHALDEA_*`; only agy launches set `CHALDEA_AGY_GATE` to the daemon's pid. The shell runs the emitter only with a non-empty gate and an executable `<PINNED>`, always exiting 0 silently. `hook-emit agy` posts only when its nearest `agy` ancestor is a direct child of the gate's pid (each launch is the daemon's child), else exits 0 unconnected. So an `agy` in a Claude thread (no gate) or nested in an agy launch (parent: a tool shell) delivers nothing; daemon ancestry stays a second check. | A session-leader test (a nested `agy` may lead a tool's PTY session); daemon ancestry alone (payloads still arrive). |
| D3 | **Public** `Agent::Agy` (`agy`). Argv: fresh `-i <prompt>`; resume `--conversation <session> [-i <prompt>]` (`-i` takes the next argument, even `--…`). Env: X1's plus `CHALDEA_AGY_GATE`; `ENV_SCRUB` adds `ANTIGRAVITY_CONVERSATION_ID`. A fresh `spawn` without a prompt is refused `bad_args` (mvp §8 D5); a promptless `resume` is manual. A store migration admits `agy`. | A promptless spawn (nothing binds before the first prompt). |
| D4 | **Binding** (rule `Ancestry`). The payload dialect follows the authenticated launch's agent; `X-Chaldea-Agent` is only a consistency check. Fresh launches bind only on `SessionStart`; resumed ones only on an invocation-zero `PreInvocation` whose `conversationId` equals the `--conversation` session, another ID being `foreign_session` (launch stays unbound). `transcriptPath` comes from the binding hook. One adapter-owned predicate serves the intake barrier, the route decision, and promotion. **Public**: mvp §2.9, hook-ingest §2.2, §2.5, §2.7. | Any `PreInvocation` binding (another conversation could bind); the header choosing (unauthenticated). |
| D5 | **Assistant text**: the C1 tailer with an agy parser. A `PLANNER_RESPONSE` with string `content` is an `assistant_message`, `created_at` `…:SSZ` written `…:SS.000Z`. Skipped: `USER_INPUT`, `GENERIC`, `SYSTEM_MESSAGE` with string `content`; `PLANNER_RESPONSE` with `tool_calls` and no `content`. Anything else is `raw_unknown` verbatim. A resume appends to the same file. | Hooks (none carries it). |
| D6 | **Input**: `ESC[200~` text `ESC[201~`, CR after 300 ms; nothing while DECSET 2004 is off. DEL and C1 are `lossy_text`, as Codex's paste. Expected: positional, byte-equal; paste, CRLF and CR as LF, TAB as four spaces, leading and trailing ASCII whitespace removed, marks kept. Pastes starting with `/` (no such command) or `!` reached the model as text (README): not refused. | Refusing TAB (here it is no key, unlike Windows Codex). |
| D7 | `counts_replies` stays true (`input`, `human`, `reply`). | — |
| D8 | **Stop**: only `fullyIdle: true` with `continuationActive: false` (every capture) gives `stop_settled` evidence; another `Stop` is `raw_unknown`, no readiness. Exit records `exited` as usual. | Every `Stop` (a busy loop would open the gate). |
| D9 | `hook-emit agy` drops a `PreInvocation` whose `invocationNum` is not 0 (tool rounds), so tool turns add no `raw_unknown`; an unparseable body is sent. | A no-event interpretation (every delivery appends an event). |
| D10 | Approval cards: **cannot**. No hook marks a dialog (README); the turn stays `running`; the owner answers in the terminal view. | A card from `PreToolUse` timing. |
| D11 | **Public** Windows is unsupported: agy `spawn` and `resume` are refused `agent_unsupported` (400) before any launch; `GET /api/adapters` omits agy. | — |

### Hook entry

```json
{
  "chaldea": {
    "SessionStart": [{ "type": "command", "command": "[ \"$CHALDEA_AGY_GATE\" ] && [ -x '<PINNED>' ] && '<PINNED>' hook-emit agy >/dev/null 2>&1; exit 0", "timeout": 10 }],
    "PreInvocation": [{ "type": "command", "command": "[ \"$CHALDEA_AGY_GATE\" ] && [ -x '<PINNED>' ] && '<PINNED>' hook-emit agy >/dev/null 2>&1; exit 0", "timeout": 10 }],
    "Stop": [{ "type": "command", "command": "[ \"$CHALDEA_AGY_GATE\" ] && [ -x '<PINNED>' ] && '<PINNED>' hook-emit agy >/dev/null 2>&1; exit 0", "timeout": 10 }]
  }
}
```

`<PINNED>` is single-quoted for `sh`. **Missing entry:** the launch never binds and raises `session_start_timeout`; the owner installs the entry and spawns again. **Removal:** delete the `chaldea` member.

### AgyDecoder

As X1's; `turn_ref` is `None` (agy has no turn ID).

| Hook | Fact |
|---|---|
| `SessionStart` | `SessionStart` |
| `PreInvocation`, `invocationNum` 0 | `PromptSubmitted` (`lastUserInput`) |
| `Stop` of D8's shape | `Stop` |
| anything else | `Other` |

## 3. Capability column (mvp §2.7)

| Capability | agy (macOS) |
|---|---|
| Hook injection | **cannot** per launch; one global entry |
| Hook events | `SessionStart`, `PreInvocation`, `Stop` |
| Session binding | D4 |
| `readiness_evidence` | `stop_settle` mode (D8) |
| First prompt | `-i <prompt>`, byte-equal |
| Text encoding, submit | D6 |
| Counted writes | `input`, `human`, `reply` |
| Extra flags | — |
| Resume | `--conversation <session> [-i <prompt>]` |
| Assistant text | transcript (D5) |
| Hook trust | none seen; checked by A1-1 |
| Approval cards (new row) | **cannot** |
| Startup landmines | folder trust dialog |
| Env scrub | adds `ANTIGRAVITY_CONVERSATION_ID` |
| Windows | unsupported (D11) |

## 4. Out of scope

Tool hooks; interrupts (Esc mid-turn sent no `Stop`); CLI version; the PWA spawn form.

## 5. Plan layer

| Claim | Test |
|---|---|
| D3's argv, env, and refusals; D11's refusal. | `core::launch` goldens; admission tests. |
| D1's command is silent with exit 0 for an unset gate and a missing, non-executable, or failing emitter. | `sh -c` test. |
| `hook-emit agy` sends nothing for an unset gate, a nested `agy`, or a non-zero `PreInvocation`; a launch's hook once. | Counting receiver. |
| D4, binding atomic with interpretation, in receipt order; a wrong ID from the right process, or vice versa, is `foreign_session`. | Route and intake tests. |
| Fixtures decode to their metas; X1's hygiene, malformed, panic claims; a non-D8 `Stop` gives no readiness. | `send/tests/agy.rs`. |
| D6's bytes, nothing written with DECSET 2004 off, DEL/C1 refused; fixture prompts match; an unexpanded TAB, untrimmed space, composed mark, or positional CRLF as LF does not. | `input_encode.rs`; writer test. |
| Excerpts give their metas' events; across stop and resume (prefix, then append) old replies appear once, new ones on the resumed launch. | `transcript` tests. |
| Misleading PTY text moves no state; only hooks, transcript lines, and exit do. | Send rig, agy launch. |
| No hooks: unbound, `session_start_timeout`. | Same rig. |

## 6. Risks

| Risk | Detection | Limit |
|---|---|---|
| `agy` resolves to the mise shim, not the launch pid. | `session_start_timeout`. | Install directory first on `PATH`. |
| agy updates itself; no known setting stops it. | `agy --version`. | Recapture per version. |
| Non-ASCII whitespace (U+3000) at a paste's ends, or a pasted real command (`/quit`), is uncaptured. | No ack. | `unconfirmed`, never resent. |
| agy asks to review the global entry. | `session_start_timeout`. | The owner answers once. |

## 7. Slices

Two PRs: (1) agent, store migration, contracts, launch and refusals, capability row, encoder, emitter, ingest binding, decoder, doc edits; (2) transcript parser and tailer.
