# A1: Antigravity CLI Adapter (main path)

A1 adds `agy` on macOS along X1's main path (`docs/design/x1-codex-adapter.md`). agy's *conversation ID* is Chaldea's *session ID*. Evidence: `fixtures/agy/1.5.27/`.

## 1. Acceptance criteria

Real agy 1.5.27, macOS; history from `GET /api/events`. **Prerequisites:** D1's entry; a folder agy trusts; `agy` resolving to the native binary.

| ID | Criterion | Real check |
|---|---|---|
| A1-1 | When `spawn --agent agy` runs with a Japanese and emoji prompt, the launch shall bind on `SessionStart`, the prompt end `acked` byte-equal, the thread `idle` with the reply. | `spawn --prompt`; `wait --input`; history: `session_bound` (hook source), `acked`, `user_message.prompt` equal to the text, `readiness_observed` (`stop_settled`), an `assistant_message` (transcript source) equal to the screen's reply. |
| A1-2 | When a prompt with Japanese, emoji, a decomposed mark, LF, and TAB is sent, it shall be recorded in D6's form and end `acked`. | `send` on A1-1's launch; `wait --input`; history as A1-1. |
| A1-3 | When `chaldea resume --prompt` runs after a confirmed stop, the same conversation shall bind and the prompt, even one starting `--`, end `acked`. | `stop`; `resume --prompt="--version …"`; `wait --input`; history: `death_confirmed` before; `session_bound` (new launch, same session ID), `acked`, `user_message.prompt` starting `--version`, one new `assistant_message`, none repeated. |
| A1-4 | While an `agy` Chaldea did not launch runs in a Claude thread or nested in an agy thread, the entry shall send no request. | With the installed entry and a receiver counting requests before authentication as the hook URL, a Claude thread and an agy thread each run `agy -p "reply ok"`, an ungated probe hook proving the nested agy ran: its own receiver gets zero requests. Control: a direct agy launch is counted. |

## 2. Decisions

| ID | Decision | Rejected |
|---|---|---|
| D1 | **Public** the owner adds the entry below to `~/.gemini/config/hooks.json` once, `<PINNED>` being the absolute path of a link they keep to the installed `chaldea` across upgrades (e.g. the install's `current/chaldea`). agy has no per-launch hook flag (README). Chaldea writes nothing under `~/.gemini`. | A checkout `.agents/hooks.json`; an executable named by the environment. |
| D2 | **Gate and origin.** Launches scrub inherited `CHALDEA_*`; only agy launches set `CHALDEA_AGY_GATE` to the daemon's pid and start time. The shell runs the emitter only with a gate and an executable `<PINNED>`, exiting 0 silently. `hook-emit-agy`, a subcommand pre-A1 binaries reject, posts only when its grandparent's parent is the gate's pid with that start time (positions, not names: macOS `/bin/sh` is `bash`), sampled before reading stdin; any unreadable, missing, reparented, or mismatched link exits 0 before connecting. Ancestry stays a second check. | A name walk (a renamed nested `agy` passes). |
| D3 | **Public** `Agent::Agy` (`agy`). Argv: fresh `-i <prompt>`; resume `--conversation <session> [-i <prompt>]` (`-i` takes `--…`). Env: X1's plus `CHALDEA_AGY_GATE`; `ENV_SCRUB` adds `ANTIGRAVITY_CONVERSATION_ID`. A fresh `spawn` without a prompt is refused `bad_args` (mvp §8 D5); a promptless `resume` is manual. A migration admits `agy`. | A promptless spawn (nothing binds before the first prompt). |
| D4 | **Binding** (rule `Ancestry`). The payload dialect follows the authenticated launch's agent; on agy launches a conflicting `X-Chaldea-Agent` is refused, an absent one passes. Fresh launches bind only on `SessionStart`; resumed ones only on an invocation-zero `PreInvocation` whose `conversationId` equals the `--conversation` session, another ID being `foreign_session` (launch stays unbound). A binding candidate needs a non-empty absolute `transcriptPath`, and the resume form a string `lastUserInput`; a malformed one is not, so a later valid hook binds. One predicate serves intake and routing; promotion uses the bound rule (candidates are never buffered). **Public**: mvp §2.9, hook-ingest §2.2, §2.5, §2.7. | Any `PreInvocation` binding (another conversation could bind); the header choosing (unauthenticated). |
| D5 | **Assistant text**: C1's tailer, agy parser. A `PLANNER_RESPONSE` with string `content` is an `assistant_message`, `created_at` `…:SSZ` written `…:SS.000Z`. Skipped: `USER_INPUT`, `GENERIC`, `SYSTEM_MESSAGE` with string `content`; `PLANNER_RESPONSE` with `tool_calls` and no `content`. Anything else is `raw_unknown` verbatim. Resume appends to the same file. | Hooks (none carries it). |
| D6 | **Input**: `ESC[200~` text `ESC[201~`, CR after 300 ms; nothing while DECSET 2004 is off. DEL and C1 are `lossy_text`, as Codex's paste. Expected: positional, byte-equal; paste, CRLF and CR as LF, TAB as four spaces, leading and trailing ASCII whitespace removed, marks kept. `/` (an unrecognized command) and `!` pastes reached the model as text (README): allowed. | Refusing TAB (here it is no key, unlike Windows Codex). |
| D7 | **Stop**: only `fullyIdle: true` with `continuationActive: false` (every capture) gives `stop_settled` evidence; another `Stop` is `raw_unknown`, no readiness. | Every `Stop` (a busy loop would open the gate). |
| D8 | `hook-emit-agy` skips only an untruncated body parsed whole as a JSON `PreInvocation` object with valid routing fields and positive integer `invocationNum` (a tool round); anything else is sent (exceptions: hook-ingest §2.13's filter limit, best-effort delivery). | A no-event interpretation (every delivery appends an event). |
| D9 | Approval cards: **cannot**. No hook marks a dialog (README); the turn stays `running`; the owner answers in the terminal view. | A card from `PreToolUse` timing. |
| D10 | **Public** Windows is unsupported: agy `spawn` and `resume` are refused `agent_unsupported` (400) before any reservation, resume's target check still first; the CLI defers to the daemon; `GET /api/adapters` omits agy. | — |

### Hook entry

```json
{
  "chaldea": {
    "SessionStart": [{ "type": "command", "command": "[ \"$CHALDEA_AGY_GATE\" ] && [ -x '<PINNED>' ] && '<PINNED>' hook-emit-agy >/dev/null 2>&1; exit 0", "timeout": 10 }],
    "PreInvocation": [{ "type": "command", "command": "[ \"$CHALDEA_AGY_GATE\" ] && [ -x '<PINNED>' ] && '<PINNED>' hook-emit-agy >/dev/null 2>&1; exit 0", "timeout": 10 }],
    "Stop": [{ "type": "command", "command": "[ \"$CHALDEA_AGY_GATE\" ] && [ -x '<PINNED>' ] && '<PINNED>' hook-emit-agy >/dev/null 2>&1; exit 0", "timeout": 10 }]
  }
}
```

`<PINNED>` is quoted for `sh` (`'` as `'\''`), then escaped for JSON. **Missing entry, or a missing or dangling pinned link:** the launch never binds and raises `session_start_timeout`; the owner checks the entry and that the link resolves to an executable, then spawns again. **Removal:** delete the `chaldea` member.

### AgyDecoder

As X1's, `turn_ref` `None`: `SessionStart` → `SessionStart`; `PreInvocation` 0 → `PromptSubmitted` (`lastUserInput`); a D7 `Stop` → `Stop`; a `PreInvocation` without a non-negative integer `invocationNum`, or 0 without a string `lastUserInput` → `SchemaMismatch`; anything else → `Other`.

## 3. Capability column (mvp §2.7)

- Hook injection: **cannot** per launch; one global entry. Hook events: `SessionStart`, `PreInvocation`, `Stop`. Hook trust: no prompt captured; A1-1 checks.
- Session binding: D4. `readiness_evidence`: `stop_settle` mode (D7). Resume: `--conversation <session> [-i <prompt>]`.
- First prompt: `-i <prompt>`, byte-equal. Text encoding and submit: D6. Counted writes: `input`, `human`, `reply` (`counts_replies` true). Extra flags: none.
- Assistant text: transcript (D5). Approval cards (new row): **cannot**. Startup landmines: folder trust dialog. Env scrub: adds `ANTIGRAVITY_CONVERSATION_ID`. Windows: unsupported (D10).

## 4. Out of scope

Tool hooks; interrupts (Esc sent no `Stop` in the capture); CLI version; PWA spawn form.

## 5. Plan layer

- D3's argv, env, refusals; D10's 400 from CLI and HTTP spawn and resume, zero reservations: `core::launch` goldens, Windows-mapped rig.
- D1's command exits 0 silently for an unset gate and a missing, non-executable, or failing emitter: `sh -c` test.
- `hook-emit-agy` sends nothing for an unset gate, a broken chain, a tool round, or a pre-A1 `<PINNED>`; it sends malformed shapes, truncated bodies, and a launch's hook once: counting receiver, injected process table.
- D4 binds atomically with interpretation, in receipt order; a wrong ID from the right process, or the reverse, is `foreign_session`; a malformed candidate then a valid one binds the valid one; an omitted, matching, or conflicting `X-Chaldea-Agent`: route and intake tests.
- Fixtures decode to their metas; X1's hygiene, malformed, panic claims; non-D7 `Stop`, no readiness: `send/tests/agy.rs`.
- D6's bytes, no write with DECSET 2004 off, DEL/C1 refused; fixture prompts match, an unexpanded TAB, untrimmed space, composed mark, or positional CRLF as LF does not: `input_encode.rs`, writer test.
- Transcript excerpts give exactly their metas' events; across stop and resume (prefix, then append) old replies appear once, new ones on the resumed launch: `transcript` tests.
- A fresh positional prompt, a PTY send, and a resumed positional prompt each reach `acked`; misleading PTY text moves no state; exit without `Stop` records `exited`; without hooks the launch stays unbound with `session_start_timeout`: send rig, agy launch.

## 6. Risks

Each shows as `session_start_timeout` unless noted.

- `agy` resolves to the mise shim, not the launch pid: put the install directory first on `PATH`.
- A wrapper between agy and the hook shell breaks D2's chain: hooks are dropped.
- agy asks to review the global entry: the owner answers once.
- agy self-updates (no known setting stops it): `agy --version`; recapture per version.
- U+3000 at a paste's ends, or a pasted real command (`/quit`), is uncaptured: no ack, `unconfirmed`, never resent.
- A pre-A1 `<PINNED>` rejects `hook-emit-agy`: hooks are dropped.

## 7. Slices

Two PRs: (1) everything but the transcript, (2) transcript parser and tailer.
