# Design: Terminal Replies in Claude's Send Gate

A fix to `docs/design/supervisor-send.md` (PR 10b) and `docs/design/pty-runtime.md` D3 for M1. Claude Code 2.1.332 queries the terminal (DA1 `CSI c`, kitty keyboard `CSI ? u`) after its `SessionStart` hook, and the responder's `Reply` writes land after the readiness basis. The (Claude, macOS) row does not count those writes (§2.1), so they alone no longer hold its first prompt `queued` or make its acknowledgement unattributable (CR-6, CR-7); every other gate and acknowledgement check still applies (a human write after intake still holds the prompt, CR-8), and the rows that still count replies keep §1's limit. `sup-send:` cites `docs/design/supervisor-send.md`, `pty:` `docs/design/pty-runtime.md`, `mvp:` `docs/mvp-design.md`.

## 1. Scope

**Changes:** one capability column, `counts_replies`, false on the (Claude, macOS) row; every site applying the counted classes reads it (§2.3).

**Does not change:** which replies are written; the store schema; reply counting on Codex and (Claude, Windows); card keys; the positional anchor (SB5). On those rows hook-based readiness takes its basis from the earlier cutoff (§2.2), which can omit a reply whose position is not yet stored, so the first prompt can stay `queued` with zero bytes; recovery `ready` (sup-send L-12). Codex's default `stop_settled` basis is separate.

## 2. Contract

### 2.1 Counted Classes per Row

`counted` is the set of origin classes whose writes count against two points: the readiness basis (they close the gate or refuse a dispatch) and the input's own position (they make its ack non-attributable).

| Row | `counts_replies` | `counted` |
|---|---|---|
| Claude, macOS | false | `{Input, Human}` |
| Claude, Windows | true until an M2 capture meets §4, then false | `{Input, Human, Reply}` |
| Codex, macOS and Windows | true | `{Input, Human, Reply}` (`ClassSet::ALL`) |

**Why a reply cannot deliver a prompt for Claude.**
(a) The daemon writes a reply only to answer a query in the PTY output stream, which another program the CLI runs can also print; no caller can submit one (pty §2.3 `WriteOrigin::VtReply`). Every reply begins with ESC and contains no CR or LF, so it cannot submit a prompt. A prompt it changed fails `prompt_matches`, and the input ends `unconfirmed`, never resent.
(b) Claude 2.1.332 consumed its post-`SessionStart` DA1 and kitty replies without effect: the prompt sent after `chaldea ready` was recorded exactly.
(c) A reply counted for ack would leave the first prompt `unconfirmed` whenever a startup reply lands between dispatch and `UserPromptSubmit`.
(d) Per row: Codex and Claude on Windows have no D3 evidence yet (D1); reverting is one column.

**Scope of the evidence.** The live record (§4) covers Claude's startup replies (2.1.332: OSC 11, DA1, kitty) and DA1 and kitty injected after `SessionStart` intake, before the prompt unit, and after it (OSC 11 is observed at startup only). The other `ReplyKind`s (DA2, DSR, DECRQM, CSI t, and the OSC colour queries other than OSC 11, pty §2.5) are a stated limit, held by (a).

### 2.2 Where the Mask Lives

- **Source:** `Capabilities::counts_replies()` (`crates/core/src/adapter.rs`). The daemon maps it once to `CountedClasses` (store) and `ClassSet` (writer).
- **Stored:** every `readiness_observed` already carries `WriteBasis { position, counted }`, `position` = `last_started(counted)` at the evidence's intake (hook evidence: the facts' `cutoff`, read before the fence advance, sup-send §2.5 "Intake facts"); no migration: the schema's `CHECK` already accepts `["input","human"]`.
- **Carried:** the open job compares with the stored mask and returns the writer `Basis { seq, counted }` in `Opened`; the guard uses it as is.
- **Ack:** attribution reads the launch's row.

### 2.3 Sites

Every send-path site takes the row's mask (D2); card keys and the positional branch (anchored at the launch's published position, SB5) keep their own sets.

## 3. Decisions

| # | Decision | Rejected |
|---|---|---|
| D1 | (Claude, macOS) counts `{Input, Human}`; every other row counts every class until its own capture. | One global set, or Claude on Windows now: D3 needs evidence per CLI and host. |
| D2 | One mask at every use: hook, settle, and owner-asserted bases, the open job, the writer guard, and ack attribution. | Exempting replies from `SessionStart` evidence only, with ack strict: §2.1 (c). |
| D3 | The writer guard takes the `Basis` stored for the open. | A hardcoded `ALL`: the writer still cancels the `spawn --prompt` case. |
| D4 | The exemption covers the `Reply` class. | A per-`ReplyKind` mask: no kind's reply can submit a prompt (§2.1 (a)). |
| D5 | The mask is a capability column, not on `/api/adapters`. | A configuration file (input-encoders F13); an API field no client uses (c1 D12). |
| D6 | The basis keeps its intake-time meaning (SB3). | Re-sampling it when only `Reply` advanced: the writer still cancels. `Sending → Queued`: forbidden (mvp:536). |

## 4. Acceptance Criteria

**Purpose layer** (M1 owner, macOS, real Claude Code, the capture build of §6.4; Windows at M2). The runs are the D3 evidence record (`fixtures/claude/<version>/vt-replies/README.md`). The PR merges only after CR-1 to CR-5 pass on macOS; if a reply affects the composer, the macOS row stays strict. "Exactly" means the `UserPromptSubmit` prompt equals the adapter's expected recorded form (`expected_prompt`), submitted once; sup-send L-6 (early hook) and L-12 (missing facts) still apply.

| ID | Criterion (EARS) | Source |
|---|---|---|
| CR-1 | When the owner answers the trust prompt in a fresh folder with `chaldea key` and then sends a first prompt from the PWA composer, the input shall reach `acked` without `chaldea ready` or a re-send, recorded exactly (outside §5's trust-key window). | mvp P-6, P-12; diagnosis |
| CR-2 | When `chaldea spawn --agent claude --prompt "<P>"` starts Claude in a trusted folder, the input shall reach `acked` without `chaldea ready` or a re-send, recorded exactly. | mvp P-6; diagnosis |
| CR-3 | When CR-1 and CR-2 run, the record shall list every reply family seen and show a DA1 or kitty reply with `intake.last_started[Reply] < reply.seq < input.seq` (`intake`: the binding `SessionStart`'s facts). | pty D3 |
| CR-4 | When DA1 and kitty replies are placed on the reply lane before the prompt unit, or between the completed unit and the `UserPromptSubmit` intake, the input shall reach `acked`, recorded exactly, with one dispatch, and the next composer and prompt shall match the control run. | §2.1 (c); pty D3 |
| CR-5 | If DA1 and kitty replies reach Claude's idle composer on the reply lane, then the composer snapshot shall be unchanged and the next prompt recorded exactly, once. | §5 |

**Plan layer** (Rust FakePty and Quint, CI macOS and Windows).

| ID | Claim (EARS) | Test | Source |
|---|---|---|---|
| CR-6 | When a (Claude, macOS) launch's replies are written after its `SessionStart` basis, the next send shall be written and `acked`. | `gate::claude_replies_after_basis` | diagnosis case 1 |
| CR-7 | When those replies start between the open job and the unit's first permission (`spawn --prompt`), the input shall be written and `acked`. | `gate::claude_replies_before_dispatch` | diagnosis case 2 |
| CR-8 | If a `Human` write starts after a Claude basis, then the input shall stay `queued` (open job) or end `cancelled` (writer) with zero input bytes. | `human::human_after_intake_before_commit`, `human::human_between_fence_and_observation`, `gate::claude_human_before_dispatch` | SB3; sup-send PR10b-CL-3, -5 |
| CR-9 | If a reply starts after the basis of a Codex or (Claude, Windows) launch, then the input shall stay `queued` or end `cancelled` with zero input bytes. | `gate::each_condition_alone`, `writer_checks`, `zero_byte_attempt` | D1 |
| CR-10 | If a reply starts after a (Claude, macOS) input's dispatch and before the hook's intake, then the hook shall ack it; a `Human` write shall not. | `ack::reply_permitted_before_intake`, `ack::matcher`; `key_after_send`, `human_during_unit` | §2.1 (c) |
| CR-11 | Every `readiness_observed` shall store its row's mask with `position` = `last_started(counted)`. | `core::adapter` table test; `evidence::basis_classes` | §2.2 |
| CR-12 | While a trust key's `human_write` commits after `readiness_observed`, the first send shall stay `queued`, and after `ready` end `unconfirmed`. | `human::trust_key_recorded_after_session_start` | §5 |
| CR-13 | Quint traces and simulation shall pass with §2.1's row masks. | `pnpm run traces:check`, `simulate`; `quint_traces` | `specs/thread_input.qnt` |

## 5. Risks

- **Late or unsolicited reply.** A late reply (the CLI's query timed out) or one answering another program's query lands at the composer. pty D4 keeps a reply out of a unit. A reply that altered the text, or a key-like reply that changes the composer's mode so the unit's Return acts on a popup, leaves no matching hook (sup-send L-11). Either way the input ends `unconfirmed` after the ack window, never resent. CR-5 probes this.
- **Trust key recorded late (limit).** Claude can bind and record `SessionStart` readiness before the worker commits the trust key's `human_write`; the key's bytes are inside the basis, but the later event closes the gate (`WriteAfterEvidence`) and makes `competing` hold (sup-send L-2). Expected rare; fresh-folder runs count it; one occurrence escalates §6.6's fix. Recovery: `chaldea ready`; the input ends `unconfirmed`.
- **Claude version changes.** M1 and M2 checklists repeat CR-1 to CR-5.
- **Windows.** Strict until an M2 capture passes; conhost answers DSR and DA outside the log (`docs/architecture.md:64`).
- **Codex.** Sends after real hooks (PR 14) may hit these refusals; exemption needs a Codex capture.
- **Dialog without a hook.** No row detects a dialog opened without a hook (mvp §2.3); a send enters it whether or not replies count (the record's excluded auto-mode run).

## 6. Capture and Follow-up

The live-record procedure, rerun for each Claude version and at M2 on Windows (§5), and the follow-up for §5's late trust-key record.

### 6.4 Capture Build, Procedure, and Record

**Capture build:** the daemon plus an uncommitted patch (nothing of it ships or is tested in CI) that adds:
- a writer-boundary trace of each write: seq, class, `ReplyKind`, the bytes, and the completion outcome; each injected tag needs a `Written` record within a bounded wait, else the run fails as dropped (`WriteRecord` keeps only a byte count, `crates/pty-runtime/src/writer.rs:218`);
- for each hook its launch id, ordinal, and `IntakeFactsV1` (the `last_started` triple); each stored basis; for each input its id, dispatch count, and completion outcome;
- a reply injector that queues given bytes on the responder's reply lane at one named point: `pre_unit` (in the driver before submit), `post_unit` (after the unit's completion, holding the `UserPromptSubmit` intake until the reply is written), or `idle`.

**Runs** (macOS, Claude 2.1.332 at the time of writing):
1. Trusted folder: `chaldea spawn --agent claude --prompt "<P>"` (CR-2, CR-3).
2. Fresh folder: read the trust choice from the thread's screen, `chaldea key <t> <n>`, then send from the PWA composer (CR-1, CR-3; T2's key bar may replace `chaldea key` once it lands).
3. Timing windows (CR-4): one run each with `pre_unit` and `post_unit` injecting `\x1b[?6c` and `\x1b[?0u`, and a control run with the same prompts and no injection. In `pre_unit`, proceed only after each tagged reply's write completed (`Written` in the trace). In `post_unit`, require `input.seq < reply.seq ≤ intake.last_started[Reply]` and verify attribution on the first hook; then compare the next idle composer snapshot and a follow-up prompt with the control run.
4. Idle composer (CR-5): snapshot `GET /api/threads/{id}/screen`; `idle` injects `\x1b[?6c` and `\x1b[?0u` with no attach, key, or `ready`; wait for each reply's completed write; snapshot again; send. The checks are the two snapshots (equal composer), the raw hook prompt against `expected_prompt`, one `UserPromptSubmit`, and one dispatch. Human control: the same bytes through the attach WebSocket, then `ready`, then a send; expected `unconfirmed` (L-2), with the hook prompt still compared.
In every run, count unexpected submissions (a `UserPromptSubmit` with no dispatch of its prompt); the startup runs list every reply family the writer trace shows. Across every fresh-folder run, count from the event order how often the trust key's `human_write` commits after `readiness_observed`, and report it as late records over fresh-folder runs; one occurrence escalates §6.6's follow-up, and the merge gate needs at least one CR-1 run outside the race.
5. Record the raw hook bodies' prompts, the traces above, and the end states, scrubbed (paths `/work/…`), in `fixtures/claude/<version>/vt-replies/README.md`, with no `<Event>-<n>.json` files, so neither fixture loader reads it. A failed criterion is written in the record and reported by the PR; the row stays `true` until it passes.

**Windows (M2):** a candidate build with the (Claude, Windows) row set to `counts_replies = false` runs the same procedure; if CR-3 sees no qualifying daemon reply (conhost answers DSR and DA itself), the row stays strict.

### 6.6 The Late Trust-Key Record (§5)

Likelihood: before `SessionStart` arrives, Claude must take the key, finish the trust dialog, start its session, spawn `sh` and `chaldea hook-emit`, and complete the HTTP intake; the worker only has to run one queued `human_write` store job (`record_humans`, `crates/daemon/src/supervisor/send/completion.rs:266`). The race needs the worker to lag by roughly tens of milliseconds; the captures did not show it. The intake facts' `human_running` marks the case. A fix is not local: comparing writer positions in the gate changes `core::input::gate`, the projections and their rebuild equality, `competing`, and Quint's atomic `humanWrite`; making readiness wait for the launch's held human records changes hook-ingest commit order.

Follow-up (the smallest safe fix): before the binding `SessionStart` transaction is submitted, give the worker a bounded wait to commit the Human records up to a writer position proven to precede the intake. This path reuses the facts' `cutoff`, already read before the fence advance (its `Human` position); `human_running` alone shows unsettled work, not which writes preceded intake. `session_bound` and readiness stay in one transaction with the original cutoff, and the open and writer checks stay. If the cutoff or the commit is uncertain, bind and keep the fail-closed behaviour. Tests for both orders: a delayed pre-intake key record lets the send reach `acked` without `ready`; a Human write after intake still leaves zero input bytes.
