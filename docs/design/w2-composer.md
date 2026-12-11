# Design: Composer and Basic Operations (MVP W2)

mvp §4 row W2 (mvp:439, :481, :617, :632): PR 19, M1; extends `docs/design/w1-pwa.md`.

## 1. Scope

**Adds** to `packages/web`: an IME-guarded composer, seven commands (§2.2), per-thread inputs, attention notes in the live strip, `raw_unknown` counts. **Daemon:** an additive `raw_unknown_count` in host and thread snapshots (D5); TypeScript and JSON Schema exports of `SpawnArgs`, `SpawnResult`, `ResumeArgs`, `ResumeResult`, `StopArgs`. No new endpoint (mvp:211).

**Leaves** the terminal view, key bar, approvals to T2 (mvp:440, :646); `close`, `task_set`, `mailbox_send`, `--assume-dead` to the CLI.

## 2. Contract

### 2.1 Composer

A `<form>` per selected thread: visible `<label>`, `<textarea>`, submit button, `type="button"` helpers; submit calls `preventDefault()` (CSP `form-action 'none'`, w1-pwa:14). Drafts live in memory per thread (`forms` §1–2).

**Enter** keydown, in order:

1. Composing — `isComposing`, `keyCode === 229`, a flag held from `compositionstart` to `compositionend`, or within 50 ms (absolute) of the last `compositionend` (flag and timestamp reset on `blur` and thread switch) → nothing, no `preventDefault` (AGENTS:23; `ime-safe-enter-submit` strategies 1–2).
2. Shift+Enter → native newline.
3. Ctrl/Cmd+Enter, or plain Enter when `(pointer: fine)` matches → `preventDefault`, then submit unless `repeat`. Plain Enter otherwise → newline.

Sizing: `field-sizing: content`, `font-size: max(1rem, 1em)`, 48 px coarse targets (`forms` §5).

**Submit** sends the value unchanged (mvp:184); empty text or UTF-8 over 256 KiB (mvp:186) sends nothing, with an `aria-invalid` described error. On `queued` the draft clears only if its revision is still the submitted one.

**Decision fill**: on an open thread whose list row waits for a pending decision (`docs/design/w1-pwa.md` §2.5), the conversation shows that decision's task report as a **decision card** when the report is a `blocked` task report, the event is in the window (`docs/design/w1-pwa.md` §2.4), and its summary has the role skill's form (`skills/chaldea-role/SKILL.md`, "End of every turn"): an `<id>` (`D-` and four hex digits), `: `, the question, `Options: `, then options separated by `, `, and an optional final `.` or `。`.

- An option with `: `, `（`, or ` (` is described, and its `<label>` is its text before the first of them; an option without one is bare, and its label is its whole text.
- The decision card shows the id, the question, the text of each described option, and one button per label (a bare option appears on its button alone), only when every label is non-empty and has no whitespace, `/`, or `,`, the labels are distinct, and the options are either all bare or all described (a mixed list stays plain so a comma inside a description does not become a bare button). Otherwise, an empty entry between separators included, the task report stays a plain line and the owner answers by typing.
- The option list is what follows `Options: ` once the summary's surrounding whitespace and its final `.` or `。` are removed, and it is split at every `, `. A summary that does not follow the role skill's form, with `, ` inside a description, can therefore show a fragment of that description as a separate option that looks valid on the decision card. A fill is draft text the owner reads in the `<textarea>` before submitting it, and the role sees the answer it gets.
- A button writes a fill (`<id>: <label>`) into the draft through the same edit as typing and sends nothing; the owner submits it as usual. It writes only while the draft is empty or equals one of the decision card's fills and the `<textarea>` is not composing (between `compositionstart` and `compositionend`, or until focus moves); otherwise the buttons are disabled with a note saying why.
- The client reads the summary for presentation only: nothing parsed enters sync, command dispatch, or the daemon.

### 2.2 Commands

`POST /api/commands/<name>`, `{ command_id, args }` (mvp:211), W1's request policy, 64 KiB reply cap, standalone validators (w1-pwa §2.2); timeout 10 s, or 40 s for `spawn`, `resume`, `stop` (supervisor.md:102-104).

| Control | Command, args | When |
|---|---|---|
| Send | `send { thread_id, text, origin: "pwa" }` | open, process `starting`/`running` |
| Mark ready | `ready { thread_id, expected_launch_id }` | open, `running` |
| It arrived / Dismiss | `input_resolve { input_id, delivered }` | input `unconfirmed` |
| Cancel | `input_cancel { input_id }` | input `queued` |
| New thread | `spawn { agent, cwd, prompt?, task? }` (empty omitted) | always |
| Stop | `stop { thread_id, expected_launch_id }` | open, launch not exited |
| Resume | `resume { thread_id, expected_launch_id }` | open, exited, death confirmed |

Unconfirmed death shows *the hint* instead of Resume: review with `chaldea stop <thread> --assume-dead`, confirm with `chaldea stop <thread> --assume-dead --launch <id>` (mvp:216; a refused resume raises `resume_blocked`, supervisor.md:122). Ready and Stop confirm in a `showModal()` dialog (`accessibility` §12) pinning the launch; a launch change closes it. Ready's dialog states the assertion: the pinned CLI's normal composer is open and empty, no popup or search; queued prompts may proceed.

**Dispatch** needs `live`; send, ready, and input commands also need a *current* copy (W1's `syncedCheck` per stream; equal non-null socket and copy epochs); Stop and Resume use the latest valid copy and the pinned launch. Each slot (spawn; per thread: send, stop or resume, ready; per input) holds one in-flight or unknown command, reserved synchronously before dispatch; a not-done command frees its slot; its Retry needs the displayed attempt, an eligible frozen target, and a current copy (Stop and Resume too), and reserves the slot again. `command_id` is `crypto.randomUUID()`, frozen with the body bytes and credential generation. **Nothing retries automatically.**

| Reply (http-surface:563-610) | Means | Controls |
|---|---|---|
| 2xx, valid | the result: `rejected` with reason; `spawn_failed`; `death_confirmed: false` | — |
| 2xx, invalid | done, unreadable | — |
| other handler code; guard and parser 4xx; 501; 409 `conflict`, `unknown_after_crash` (own texts) | settled | — |
| 409 `in_progress`, undecodable 409; 503 `outcome_unknown`, unparsed 503; 500; transport; timeout; body-read failure | unknown | "check the thread", Forget |
| 408; 503 `busy`, `shutting_down`, `disk_full`, `store_failed` | not done | Retry, Forget |
| 401 | not done; W1's compare-and-delete with the frozen generation | — |

Ambiguous outcomes are never retried: a retry may miss the receipts that saw the attempt (http-surface:616). Retry, after `retry_after`, exists only for not-done attempts within their socket session (no reopen, `hello`, epoch or generation change since). Only a 2xx or settled reply settles; a late reply (its context changed) updates only its own result, never drafts, selection, or newer slots. An unresolved command shows its state (a Send, its frozen text); nothing infers which command took effect. Forgetting an unknown command keeps the draft and warns that resending is new. W1's status region announces outcomes and refusals.

### 2.3 Thread Copy Additions

From the thread's own stream (F1):

- `launch`: id, `exited` (`exit_reason` set), `death_confirmed`; from `ThreadSnapshot.launch` (sync.rs:222) and that id's launch events.
- `inputs`: state, `reason`, `by`, `created_by`, preview. Snapshots give non-terminal inputs without reason or `by` (omitted until a transition); up to 20 terminal transitions observed by this copy.
- `rawUnknown`: the snapshot's `raw_unknown_count` plus accepted forward envelopes of `kind` `raw_unknown` after its base (replays from 0). Host likewise.
- `brief`: for the list row (`docs/design/w1-pwa.md` §2.5): the newer of the latest task summary and assistant text (200 characters; base64 content labelled, not shown) with its time, the seq and whole summary of the latest `task_set`, and the seq of the latest `user_message` (0 when none). Set per event; a snapshot seeds it from its `recent_events` in seq order and takes nothing else from them.

### 2.4 Inputs, Attention, Counts

| State | Shown | Actions |
|---|---|---|
| `queued` | waiting for readiness | Cancel |
| `sending`, `sent` | in flight | — |
| `unconfirmed` | may have reached the CLI | It arrived, Dismiss |
| terminal | reason, `by` | — |

No resend (mvp:185); replies never change streamed state.

**Attention**: in the selected thread's live strip, a `<section aria-label="Attention">` (not a live region) from the thread's *valid* copy only, never host "last known" values: each open card first (its tool, "Answer", then a `tool_input` preview; `docs/design/t2-terminal.md` §2.5–§2.6), then its causes (mvp:141-147), one note per cause, a cause that names an input showing a preview of that input's text (up to 60 characters) while the input is still in the copy, then `awaiting_approval` while no card is open. Notes carry no input action; the inputs below them do. `session_start_timeout`, `startup_stall`, `input_gate_timeout`, `resume_blocked` → "Actions in terminal" (the terminal surface's Mark ready, Stop, Resume); `input_gate_timeout` with the turn `unknown` → the one-more-Mark-ready hint; `resume_blocked` → the hint; `input_unconfirmed`, `awaiting_approval` → none. Entries follow `status_changed`, snapshots, unfollowing. Other threads' attention shows on their list rows (`docs/design/w1-pwa.md` §2.5).

**Counts**: thread and host.

## 3. Decisions

| # | Decision | Rejected | |
|---|---|---|---|
| D1 | Retry only not-done attempts, with frozen id and body. | Retrying ambiguous outcomes (needs daemon-checked receipts). | reversible |
| D2 | Plain Enter submits on a fine primary pointer (not keyboard detection). | Everywhere (soft keyboards compose words). | reversible |
| D3 | A composing Enter is left to the IME. | `preventDefault` first (disturbs confirmation). | reversible |
| D4 | Commands and drafts get their own pure reducer. | One reducer. | reversible |
| D5 | Snapshots carry `raw_unknown_count`, counted in their read transaction (event-store §2.7); no `schema_version` bump; daemon, CLI, and PWA ship as one binary. A newer CLI or tab fails visibly on an older daemon's snapshots (inspect: unreadable snapshot; tab: schema error), losing and writing nothing, until the restart or reload an upgrade needs. | Client-side counting (snapshots hide earlier events). | reversible |
| D6 | `assume_dead`, `close`, approvals stay out. | In the PWA (host evidence, mvp:216; T2). | reversible |
| D7 | Input state is the stream's. | Optimistic state. | — |

## 4. Acceptance Criteria

**Purpose layer** (M1 owner, macOS, Claude Code; browser versions recorded).

| ID | Criterion (EARS) |
|---|---|
| W2-1 | While composing Japanese with the macOS IME (Safari, Chrome), a confirming Enter shall not send; a later Enter shall (P-11). |
| W2-2 | When Japanese, emoji, decomposed marks, and newlines are sent, Claude's recorded prompt shall equal the expected form (P-6). |
| W2-3 | When the owner spawns, sends, marks ready, stops, and resumes (390 px, desktop), each shall take effect and show its result. |

**Plan layer** (Vitest; Playwright on Chromium, WebKit, desktop, 390 px, with fixtures where the operation matters; each fails on revert).

| ID | Claim (EARS) | Test |
|---|---|---|
| W2-4 | The composer shall follow §2.1's Enter rules, each guard alone. | `composer.keys`; `ime_sequences` |
| W2-5 | While a slot's outcome is unknown, it shall send nothing; not-done Retry shall repeat the bytes in-session; one command per gesture. | `commands.retry`, `commands.slots`; `send_outcome_unknown`, `send_not_done_retry`, `double_submit`, `retry_session` |
| W2-6 | Stored input text shall equal the submitted value; drafts shall clear only per §2.1. | `send_intact`, `send_rejected_keeps_draft`, `draft_edit_during_send`, `oversize_no_post` |
| W2-7 | Inputs shall render and act per §2.4. | `inputs.project`; `unconfirmed_resolve`, `gate_timeout_cancel` |
| W2-8 | The live strip's attention shall show valid-copy causes and turn state only. | `attention.entries`; `gate_timeout_cancel` |
| W2-9 | Counts shall be exact. | daemon `snapshot_raw_unknown_count`; `raw_unknown.count` |
| W2-10 | Controls shall follow §2.2's availability, pinning, and replies. | `commands.map`; `ready_opens_gate`, `spawn_stop_resume`, `spawn_failed`, `stop_dialog_pins`, `command_401` |
| W2-11 | Outside `live`, or without the current copy §2.2 requires, no command shall be sent; drafts shall be kept. | `commands.locked`; `offline_locks`, `catch_up_after_hello` |
| W2-12 | With the terminal view closed, the page shall send only §2.2's commands (no `/screen`, attach, `key`; the open view's attach and card `key` requests are `docs/design/t2-terminal.md` §2.5–§2.6), stay CSP-clean, and fit 390 px. | `request_policy`, `csp_clean`, `layout_390` |

## 5. Risks

- **Double send**: slots and frozen ids; Forget then Send, or reload, is deliberate.
- **Lost Japanese text**: drafts survive failures and late replies, not reloads (mvp:220).
- **IME gaps**: CI synthesizes compositions; real IMEs are W2-1; Android, Phase 2.
- **Token scope**: the owner token permits keys and attach (mvp:257), unused here.
- **Ready misuse**: the prompt is attributed or `unconfirmed`, not resent (mvp:172).
- **Limit, strip height**: the live strip's height is capped at every width (lower under 48rem) and scrolls by itself. Open cards come first, and when the thread's first card opens the strip scrolls to its top (focus stays where it was), so that card's "Answer" is in view; further cards, notes, and inputs are reached by scrolling inside the strip.
