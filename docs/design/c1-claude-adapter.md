# C1: Claude Code Adapter (lite) and the Rescue Read Surface

Design for mvp §4 row C1.

## 1. Acceptance criteria

FC: FakeCli/FakePty CI (macOS, Windows); M1: real Claude on macOS (Windows at M2).

| ID | Criterion | Check |
|---|---|---|
| C1-1 | When a Claude launch is reserved, its argv shall carry `--settings <state_dir>/claude-settings.json` and `--session-id` or `--resume`, and the user's settings files shall stay byte-equal. | FC; M1 P-1 |
| C1-2 | When Claude starts in a trusted folder, its `SessionStart` shall bind the launch and, with intake facts, record `session_start` readiness. | FC; M1 |
| C1-3 | Every committed fixture shall decode to its recorded fact and events. | FC |
| C1-4 | If a decoder panics on a hook payload or transcript line, then the daemon shall keep the bytes as `raw_unknown` and keep serving. | FC |
| C1-5 | When a corpus prompt is sent, Claude shall record it once in its captured expected form and the input shall end `acked`. | FC; M1 P-6 |
| C1-6 | If an input is not acknowledged in the ack window, then it shall end `unconfirmed` with no second submit. | FC; M1 P-15 |
| C1-7 | When a card is open, it shall resolve `ran` only under D15, else close at the turn boundary; a card stale at open shall refuse its key (`card_closed`). | FC |
| C1-8 | While a launch is bound, the tailer shall store assistant text with its cursor atomically and start a new generation whenever continuity is disproved. | FC |
| C1-9 | If the transcript path is not an absolute regular file, then the tailer shall read nothing and block nothing. | FC |
| C1-10 | When a launch exits, the tailer shall read the rest (`partial_line` for a trailing fragment); when resumed, the same session shall bind and the cursor continue. | FC; M1 P-18 |
| C1-11 | When a thread reader requests its screen, the daemon shall answer `ScreenResponse` within its size bound and append no event. | FC |
| C1-12 | When `chaldea inspect` runs, it shall print the thread's state and screen, or the summary when the snapshot cannot be read. | FC; M1 |
| C1-13 | While Claude stalls before `SessionStart`, the thread shall carry `session_start_timeout` and the daemon shall write no byte. | FC |
| C1-14 | If a bound launch receives another session's `SessionStart`, then it shall be `foreign_session` and the binding shall stay. | FC |
| C1-15 | When a turn's `Stop` is followed, before its settle passes its fence check, only by subagent tool hooks (D19), the settle shall be eligible from `SETTLE` after the `Stop`'s commit, once intake is quiet, and the thread shall record `stop_settled` and become `idle`; a prompt then sent shall be written once and end `acked`; or end `cancelled` with zero bytes when a subagent tool hook or the `UserPromptSubmit` of Claude's own completion turn is taken in after the open job samples the fence and before the writer's first permission (one taken in before that sample keeps it `queued`); or, written as Claude's completion turn starts, end `acked` by an attributable hook, or become `unconfirmed` when the ack window expires and still `acked` if such a hook arrives later, never resent (risks below). | FC; M1 |

## 2. Decisions

| # | Decision | Rejected |
|---|---|---|
| D1 | **Public** `GET /api/threads/{thread_id}/screen`: `READERS`, thread read check, `ReadStream`; errors 404, 409 `no_live_launch`, 503 `busy`, 500 `internal`. `ScreenResponse`: `thread_id`, `launch_id`, `cols`, `rows`, `cursor`, `modes`, one text line per row, `truncated`; body ≤ 512 KiB. | Owner only (orchestrators could not diagnose children); the cell grid. |
| D2 | **Public** `chaldea inspect <thread> [--json]` (owner token): one snapshot read (`cursor_ahead` fallback, 16 MiB cap), then the screen; `ThreadSummary` fallback; `InspectOutput`, `ErrorBody` errors; exit 0/1/2/4. | A snapshot route; raising the client's global cap. |
| D3 | **Public** Claude argv gains `--settings`; one settings file per daemon start. | One per launch. |
| D4 | Six Claude hook events: `SessionStart`, `UserPromptSubmit`, `Stop`, `PermissionRequest`, `PreToolUse`, `PostToolUse`. | All eight (no kind carries `SessionEnd`, `Notification`). |
| D5 | A launch keeps its first binding across `/clear` and in-session `/resume`. | Following the new session. |
| D6 | Claude keeps binding rule `SessionId`. | `Ancestry` (unverified on real hosts). |
| D7 | A caught decoder panic is `raw_unknown` `schema_mismatch`; only pure parsing runs in the recovered region. | A reason `decoder_panic`. |
| D8 | Prompt forms come from captures; `prompt_matches` accepts only them, and a folded paste of any size whose body equals the sent text. | Every transform subset; a size threshold (it refused real folded prompts). |
| D9 | No VT snapshot when a card opens. | Recording one (`interpret` is data only). |
| D10 | Continuity is a SHA-256 of the read prefix, checked in full at every open and the final read, and each poll by `file_id`, size, and the 64 KiB before the read position and the batch's end (§3). | A tail window alone (misses deeper rewrites); full re-hash per poll (O(n²)). |
| D11 | The CLI version is `claude --version` per launch (own process tree, 5 s deadline, 4 KiB output cap); failure, non-zero exit, or the cap records `null`. | `null` (arch §2 wants the version). |
| D12 | `GET /api/adapters` gains no readiness column. | A field no client acts on. |
| D13 | `open_regular` lives in `pty-runtime`, Windows FFI in `windows::sys`. | `cfg` code in the daemon. |
| D14 | A value over 64 MiB is one `BlobRef` blob of internal parts, served by `/api/blobs`; the producer spools it; parts, event, refs, and cursor commit in one transaction. | Truncation (a second exception to verbatim `raw_unknown`); halting the tailer. |
| D15 | A `PostToolUse` resolves a card `ran` only if received after the turn watermark and the card, with exactly one equal open card; a card received below the watermark closes at open. No other card rule. | Counting the turn's calls. |
| D16 | A prompt Claude 2.1.331 would run as a command (`!` first, ignoring DEL and C1 controls, or `/` first after trimming) is refused before any write at `send` and `spawn --prompt` (`rejected` `lossy_text`, mvp D6); the owner types commands through attach. | Sending them (no `UserPromptSubmit`, so only `unconfirmed`). |
| D17 | (Claude, macOS) counts `Input` and `Human` writes, not VT replies, against the readiness basis and the ack (`Capabilities::counts_replies`, `docs/design/claude-replies.md`; record `fixtures/claude/<version>/vt-replies/README.md`): Claude 2.1.332 queries the terminal after `SessionStart`. (Claude, Windows) counts replies until an M2 capture. | Counting replies (the first prompt stays `queued` or is `cancelled`); one global set. |
| D18 | The settings file sets `"promptSuggestionEnabled": false`, so by default a Claude that Chaldea launches shows no prompt suggestion, neither the example at session open nor the next prompt after a turn (Claude 2.1.333): the screen and `inspect` text carry no color, and the grey suggestion reads as unsent input. `--settings` ranks above the user, project, and local files for that session only, so the user's own settings stay untouched. Suggestions are therefore off by default, not guaranteed: managed settings outrank the file, and an effective `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION` overrides the setting, whether inherited from the daemon's environment or set through the `env` block of Claude's settings (Claude's documented order). | Setting that variable in the launch environment (a second channel for one setting). |
| D19 | A subagent tool hook is a `PreToolUse` that decodes, or a `PostToolUse` that resolves no card, whose top-level `agent_id` is a non-empty string (captured on 2.1.331 and 2.1.333: `fixtures/claude/2.1.333/README.md`). It keeps its `tool_activity` and leaves the settle candidate below it standing (supervisor-send §2.4); everything else a subagent sends (its card, an undecodable hook) ends the candidate as any hook does, and a `Stop` with such an `agent_id` is `Other`. Reason: the hook's own origin identifies which delivery the settle can skip, while a worker count or `Stop.background_tasks` cannot identify an interleaved main-session delivery. | Every hook ending the settle (a thread waiting on its background workers stays `unknown` and takes no prompt until `ready`); counting subagents through `SubagentStart`/`SubagentStop` or `Stop.background_tasks`. |

## 3. Risks and limits

| Risk | Detection | Limit, and why it holds |
|---|---|---|
| `SessionStart` before the trust prompt is answered. | M1 P-12. | If seen, Claude rows switch to `OwnerOnly`; `input_gate_timeout` asks for `ready`. |
| No readiness at bind without intake facts (supervisor-send L-12). | `inspect`; `input_gate_timeout`. | The gate stays closed until evidence or `ready`. |
| A late or unsolicited VT reply reaches the composer on (Claude, macOS) (D17; `docs/design/claude-replies.md` §5, CR-5). | The screen; no matching hook. | The input ends `unconfirmed` after the ack window, never resent; the owner resolves it. |
| A trust key's `human_write` commits after the binding `SessionStart`'s `readiness_observed` (`docs/design/claude-replies.md` §5, CR-12). | `input_gate_timeout`; counted in the M1 live record. | The send stays `queued`; after `ready` it ends `unconfirmed` and the owner resolves it. One occurrence escalates the follow-up fix (`docs/design/claude-replies.md` §6.6). |
| `--resume` starts a new session id. | M1 P-18. | Nothing reaches an unbound launch; a new thread recovers. |
| Windows hook shell rejects the command. | M2. | Fix the settings string. |
| An emitter path containing `${CLAUDE_PROJECT_DIR}` is rewritten by Claude. | `session_start_timeout`. | Not fixed: no real install path has it. |
| An unfolded paste trimmed to `exit`, `quit`, `:q`, `:q!`, `:wq`, or `:wq!` runs `/exit` (outside D16). | The launch exits. | Not fixed: Claude's TUI does the same; the input ends `unconfirmed`; refusing would track Claude's submit handler. |
| An escaped descendant or late write can change the version read (D11). | `cli_version`. | Not fixed: diagnostic only. |
| After `/clear` the thread follows the old session (D5). | `foreign_session`. | A send ends `unconfirmed`, never resent. |
| A denied card (Esc on the dialog: no hook) stays open, the turn `awaiting_approval`, and a plain `ready` answers `card_open`. A later equal call marks it `ran`. | M1 P-16; `input_gate_timeout`. | The next turn boundary supersedes it, or the owner, seeing no dialog, runs `ready --dismiss-card` (`docs/design/esc-orphan-card.md`); a late completion can mark a newer identical card `ran` (E8). |
| A subagent tool hook taken in between the gate opening and the writer's first permission (D19). | The input ends `cancelled`. | Zero bytes written (supervisor-send SB7); the caller sends again. |
| An in-flight send whose PTY write completed, whose text equals the prompt Claude generates for a subagent's completion (`<task-notification>…`, `<agent-message …>`), can end `acked` by the hook of Claude's own completion turn without being submitted (D19). | — | Accepted: that text is Claude's own and carries per-run ids. |
| A send written as Claude's own completion turn starts (D19). | The input stays `sent`. | The completion's prompt matches no input. The input becomes `unconfirmed` when the ack window expires and `acked` if an attributable hook arrives, before or after; never resent, and the owner resolves only those left `unconfirmed`. |
| A subagent's permission dialog after the turn's `Stop` (D19). | The turn goes `awaiting_approval` (a plain `ready` answers `card_open`), then `running` once the last card resolves. | After the last card resolves, the completion turn's `Stop` or a plain `ready` recovers; `ready --dismiss-card` is for a card still open whose dialog is gone. A send may be written before a late `PermissionRequest` is taken in; the prompt and Return can then reach the dialog (as supervisor-send L-11's residual harm). Never resent; the owner answers through attach. |
| **L-13 after C1.** Receipt order can close a legitimate card at open (a late `UserPromptSubmit`) or leave a stale card whose key reaches the composer (a late `PermissionRequest`). | The screen. | The owner sees `card_closed` or a contradicting card and answers through attach (T1, T2). |
| A same-inode rewrite of read bytes, truncate-and-regrow included; Claude 2.1.331 does this to remove a discarded message, within the last 64 KiB, or, for an older line, the whole file (only files up to 50 MiB). | Within 64 KiB before the read position or a batch's end: the next window check; deeper: the next open's or final read's prefix check. | May be missed: a deeper rewrite between those checks or during the final read, and any after its last check; history keeps what was read. An incomplete final check is logged as unverified. |
| The modification time moves back. | The next poll's full prefix check. | May be missed if that read fails; the next open or final read checks again. |
| A truncate or replace between the last check and the commit. | The post-commit check or the next poll, when the id changed or the size fell below the offset. | The batch stays in history; a new generation follows. |
| File descriptors run out. | Tailer log. | Ingest stalls and retries; bytes stay in the file. |
| Lenient forms where captures do not cover a transform. | C1-5. | Two candidates ack none. |
| Memory per line. | — | Values over 64 MiB spool (D14); a line holds at most about 192 MiB plus fixed buffers and a one-bit-per-container tokenizer stack. |
| A resume before the old tailer's final read, or a line growing through it. | Tailer log. | A line still being written may be stored as `partial_line`. A resume is reserved without awaiting the old launch's final read, so the next tailer reads from the cursor: a reply line, Claude's or agy's, appended after the old launch's last poll is stored once under the resumed launch when that launch binds the same transcript. If the resumed launch exits unbound (a promptless agy resume closed before any prompt, a spawn failure), the line stays unread in the file until a later launch of the thread binds it, and is missing from history if the thread is closed first. |
