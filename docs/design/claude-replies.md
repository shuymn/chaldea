# Design: Terminal Replies in Claude's Send Gate

A fix to `docs/design/supervisor-send.md` (PR 10b) and `docs/design/pty-runtime.md` D3 for M1. Claude Code 2.1.332 queries the terminal (DA1 `CSI c`, kitty keyboard `CSI ? u`) after its `SessionStart` hook. The responder's `Reply` writes land after the readiness basis, so the first prompt stays `queued` until `input_gate_timeout` or is `cancelled` with zero bytes, by timing (§6.0). `sup-send:` cites `docs/design/supervisor-send.md`, `pty:` `docs/design/pty-runtime.md`, `mvp:` `docs/mvp-design.md`.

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
(a) The daemon writes a reply only to answer a query in the PTY output stream, which another program the CLI runs can also print; no caller can submit one (pty:341). Every reply begins with ESC and contains no CR or LF, so it cannot submit a prompt. A prompt it changed fails `prompt_matches`, and the input ends `unconfirmed`, never resent.
(b) Claude 2.1.332 consumed its post-`SessionStart` DA1 and kitty replies without effect: the prompt sent after `chaldea ready` was recorded exactly.
(c) A reply counted for ack would leave the first prompt `unconfirmed` whenever a startup reply lands between dispatch and `UserPromptSubmit`.
(d) Per row: Codex and Claude on Windows have no D3 evidence yet (D1); reverting is one column.

**Scope of the evidence.** The live record (§4) covers Claude's startup replies (2.1.332: OSC 11, DA1, kitty) and DA1 and kitty injected after `SessionStart` intake, before the prompt unit, and after it. Other `ReplyKind`s are a stated limit, held by (a).

### 2.2 Where the Mask Lives

- **Source:** `Capabilities::counts_replies()` (`crates/core/src/adapter.rs`). The daemon maps it once to `CountedClasses` (store) and `ClassSet` (writer).
- **Stored:** every `readiness_observed` already carries `WriteBasis { position, counted }`, `position` = `last_started(counted)` at the evidence's intake (hook evidence: the facts' `cutoff`, read before the fence advance); no migration (§6.0).
- **Carried:** the open job compares with the stored mask and returns the writer `Basis { seq, counted }` in `Opened`; the guard uses it as is.
- **Ack:** attribution reads the launch's row.

### 2.3 Sites

Every send-path site hardcoding all classes takes the row's mask; card keys and the positional branch keep their own sets (§6.0).

## 3. Decisions

| # | Decision | Rejected |
|---|---|---|
| D1 | (Claude, macOS) counts `{Input, Human}`; every other row counts every class until its own capture. | One global set, or Claude on Windows now: D3 needs evidence per CLI and host. |
| D2 | One mask at every use: hook, settle, and owner-asserted bases, the open job, the writer guard, and ack attribution. | Exempting replies from `SessionStart` evidence only, with ack strict: §2.1 (c). |
| D3 | The writer guard takes the `Basis` stored for the open. | A hardcoded `ALL`: the writer still cancels the `spawn --prompt` case. |
| D4 | The exemption covers the `Reply` class. | A per-`ReplyKind` mask: no kind's reply can submit a prompt (§2.1 (a)). |
| D5 | The mask is a capability column, not on `/api/adapters`. | A configuration file (input-encoders F13); an API field no client uses (c1 D12). |
| D6 | The basis keeps its intake-time meaning (SB3). | Re-sampling it when only `Reply` advanced: the writer still cancels. `Sending → Queued`: forbidden (mvp:535). |

## 4. Acceptance Criteria

**Purpose layer** (M1 owner, macOS, real Claude Code, the capture build of §6.4; Windows at M2). The runs are the D3 evidence record (`fixtures/claude/<version>/vt-replies/README.md`). The PR merges only after CR-1 to CR-5 pass on macOS; if a reply affects the composer, the macOS row stays strict. "Exactly" means the `UserPromptSubmit` prompt equals the adapter's expected recorded form (`expected_prompt`), submitted once; sup-send L-6 (early hook) and L-12 (missing facts) still apply.

| ID | Criterion (EARS) | Source |
|---|---|---|
| CR-1 | When the owner answers the trust prompt in a fresh folder with `chaldea key` and then sends a first prompt from the PWA composer, the input shall reach `acked` without `chaldea ready` or a re-send, recorded exactly (outside §5's trust-key window). | mvp P-6, P-12; diagnosis |
| CR-2 | When `chaldea spawn --agent claude --prompt "<P>"` starts Claude in a trusted folder, the input shall reach `acked` without `chaldea ready` or a re-send, recorded exactly. | mvp P-6; diagnosis |
| CR-3 | When CR-1 and CR-2 run, the record shall list every reply family seen and show a DA1 or kitty reply with `intake.last_started[Reply] < reply.seq < input.seq` (`intake`: the binding `SessionStart`'s facts). | pty D3 |
| CR-4 | When DA1 and kitty replies are placed on the reply lane before the prompt unit, or between the completed unit and the `UserPromptSubmit` intake, the input shall reach `acked`, recorded exactly, with one dispatch, and the next composer and prompt shall match the control run. | §2.1 (c); pty D3 |
| CR-5 | If DA1 and kitty replies reach Claude's idle composer on the reply lane, then the composer snapshot shall be unchanged and the next prompt recorded exactly, once. | §5 |

**Plan layer** (Rust FakePty and Quint, CI macOS and Windows; §6.2, §6.3). CR-6 and CR-7 fail on today's code.

| ID | Claim (EARS) | Test | Source |
|---|---|---|---|
| CR-6 | When a (Claude, macOS) launch's replies are written after its `SessionStart` basis, the next send shall be written and `acked`. | `gate::claude_replies_after_basis` | diagnosis case 1 |
| CR-7 | When those replies start between the open job and the unit's first permission (`spawn --prompt`), the input shall be written and `acked`. | `gate::claude_replies_before_dispatch` | diagnosis case 2 |
| CR-8 | If a `Human` write starts after a Claude basis, then the input shall stay `queued` (open job) or end `cancelled` (writer) with zero input bytes. | `human::human_after_intake_before_commit`, `human::human_between_fence_and_observation`, `gate::claude_human_before_dispatch` | SB3; sup-send PR10b-CL-3, -5 |
| CR-9 | If a reply starts after the basis of a Codex or (Claude, Windows) launch, then the input shall stay `queued` or end `cancelled` with zero input bytes. | `gate::each_condition_alone`, `writer_checks`, `zero_byte_attempt` | D1 |
| CR-10 | If a reply starts after a (Claude, macOS) input's dispatch and before the hook's intake, then the hook shall ack it; a `Human` write shall not. | `ack::reply_permitted_before_intake`, `ack::matcher`; `key_after_send`, `human_during_unit` | §2.1 (c) |
| CR-11 | Every `readiness_observed` shall store its row's mask with `position` = `last_started(counted)`. | `core::adapter` table test; `evidence::basis_classes` | §2.2 |
| CR-12 | While a trust key's `human_write` commits after `readiness_observed`, the first send shall stay `queued`, and after `ready` end `unconfirmed`. | `human::trust_key_recorded_after_session_start` | §5 |
| CR-13 | Quint traces and simulation shall pass with §2.1's row masks. | `pnpm run traces:check`, `simulate`; `quint_traces` | §6.3 |

## 5. Risks

- **Late or unsolicited reply.** A late reply (the CLI's query timed out) or one answering another program's query lands at the composer. pty D4 keeps a reply out of a unit. A reply that altered the text, or a key-like reply that changes the composer's mode so the unit's Return acts on a popup, leaves no matching hook (sup-send L-11). Either way the input ends `unconfirmed` after the ack window, never resent. CR-5 probes this.
- **Trust key recorded late (limit).** Claude can bind and record `SessionStart` readiness before the worker commits the trust key's `human_write`; the key's bytes are inside the basis, but the later event closes the gate (`WriteAfterEvidence`) and makes `competing` hold (sup-send L-2). Expected rare; fresh-folder runs count it; one occurrence escalates §6.6's fix. Recovery: `chaldea ready`; the input ends `unconfirmed`.
- **Claude version changes.** M1 and M2 checklists repeat CR-1 to CR-5.
- **Windows.** Strict until an M2 capture passes; conhost answers DSR and DA outside the log (`docs/architecture.md:64`).
- **Codex.** Sends after real hooks (PR 14) may hit these refusals; exemption needs a Codex capture.
- **Dialog without a hook.** No row detects a dialog opened without a hook (mvp §2.3); a send enters it whether or not replies count (the record's excluded auto-mode run).

## 6. Implementation Notes

Not part of the design text; for the PR brief.

### 6.0 Sites That Hardcode Every Class Today

Changed to the row's mask: hook evidence position (`hooks.rs:293` via `probe.rs:56-59`) and annex (`hooks.rs:269`); settle position (`driver.rs:389-391`); the settle and `ready` annex (`driver.rs:476`); `ready_op` (`commands.rs:277`); the send guard (`driver.rs:757-760`); ack attribution's `Reply` comparison (`attribution.rs:121`), applied only when `counted` has `Reply`. Paths are under `crates/daemon/src/supervisor/send/`.

**Unchanged:** `driver.rs:590-596` and `writer.rs:709-712` (they apply the given mask); card keys (`commands.rs:469-472`); the positional branch (`attribution.rs:107-110`) and its anchor (`crates/daemon/src/supervisor/ops.rs:265`).

The two diagnosed refusals: the open job's SB3 check (`crates/daemon/src/supervisor/send/driver.rs:586-598`) and the writer's `WriteSinceBasis` (`crates/pty-runtime/src/writer.rs:709-712`). The stored basis is `EventAnnex::Readiness(WriteBasis { launch_id, position, counted })` (`crates/daemon/src/store/annex.rs:36-40`); the schema `CHECK` accepts `["input","human"]` (`crates/daemon/src/store/schema.rs:88-90`). The reply kinds outside the live record: DA2, DSR, DECRQM, CSI t, and the OSC colour queries other than OSC 11 (pty §2.5). OSC 11 is observed at startup only; DA1 and kitty are observed and also injected.

### 6.1 Files

- `crates/core/src/adapter.rs`: `counts_replies: bool` in `Capabilities::new` and the four rows (Claude macOS false, the others true); `counts_replies()`; the row test asserts each row. Update the other `Capabilities::new` callers (`crates/core/src/input/encode.rs:680`, `:970`) and the `compile_fail` doctest (`adapter.rs:82-112`).
- `crates/daemon/src/supervisor/send/`:
  - `counted(caps) -> CountedClasses` next to `classes` (`driver.rs:503`).
  - `IntakeFactsV1::position(counted)` (over the `cutoff`) replaces `position()` (`probe.rs:56-59`, its doc comment included), used at `hooks.rs:293`; `Events::readiness` (`hooks.rs:269`) takes the mask.
  - The settle pass (`driver.rs:389-391`) maxes over the mask; `readiness_in` (`driver.rs:450-484`) takes `counted` beside `position`; `ready_op` (`commands.rs:277`) calls `last_started(classes(counted))`.
  - `Opened` replaces `basis: u64` with `basis: Basis`; the guard (`driver.rs:757-760`) uses it.
  - `attribute` (`attribution.rs:73`) takes the row's `CountedClasses` (`hooks.rs` has `self.host_os`; the test `ack::matcher`, `tests/ack.rs:540`, passes it).
- No change to the store schema. `crates/pty-runtime` gains `WriterObserver::published_lower_bound` (each class's published position, one load each, no consistency check or wait). `IntakeFactsV1` keeps `last_started` per class and gains `cutoff`: that lower bound, read by `SupervisorProbe::facts` before its fence advance, which hook evidence takes its basis from, so a `Human` write started after the intake point is above the basis; a write the bound leaves out can leave the latest counted position above the basis, which fails closed (sup-send L-12). Every facts the probe writes has one; facts from older probes may omit it, still parse, and supply no evidence. A trust key is written before Claude emits `SessionStart`, so it is below the cutoff either way: §5's late-record window is unchanged.

### 6.2 Tests

New (each seen failing on the parent commit or with its guard removed, then passing):

- `gate::claude_replies_after_basis` (case 1): `rig.claude()`; the child emits `\x1b[?u\x1b[c`; wait until both replies are in `child.input()`; send; two passes → `sent`; a matching `UserPromptSubmit` → `acked`. Today: `queued`.
- `gate::claude_replies_before_dispatch` (case 2): `rig.spawn(Agent::Claude, Some("hello"))`; `before_submit` emits the same queries and waits for their replies; paste on and `SessionStart` → `sent`, then `acked`. Today: `cancelled` (`WriteSinceBasis`).
- `gate::claude_human_before_dispatch`: `before_submit` submits a `Key` unit to the launch's session and waits until the key is permitted. Assert the input unit's completion is `NotStarted(WriteSinceBasis)` (the launch's one input record in the writer log, read once the input is `cancelled`), the input `cancelled`, and the child's input since the open exactly the key's bytes (no paste marker, no prefix). The Codex writer case in `writer_checks` asserts the same with the DSR reply's bytes.
- `human::human_after_intake_before_commit` (the open mask): `rig.spawn(Agent::Claude, None)`, unbound, paste on; pause in the `sampled` test point of the first binding `SessionStart` (after its facts, before its job); write an attach unit and await its report, which follows its `human_write` commit and the `human_unsettled` decrease; resume, so the hook's job commits `session_bound` and `readiness_observed` after it. Assert the projection is otherwise open (`gate` on the launch's view is `Open`: the human write precedes the evidence and the bind's turn start), `human_unsettled` is 0, and `last_started[Human]` is above the basis; then a send stays `queued`, zero bytes. Removing `Human` from the open job's mask fails it.
- `human::trust_key_recorded_after_session_start` (CR-12): hold `record_job`; `chaldea key` in a task, wait for its bytes at the child; the binding `SessionStart` commits; release, then await the key's completed report (`written`, after its `human_write` committed), so the unsettled-unit guard is no longer what holds the send. A send stays `queued` with `Closed(WriteAfterEvidence)`; after `ready` it is written and the matching hook leaves it `unconfirmed`.
- `human::human_between_fence_and_observation` (the cutoff): the binding `SessionStart` parked after its fence advance, before its observation (the `observe` test point, after the cutoff); an attach unit written and recorded; resume; a DA1 reply; a send stays `queued` and the child's whole input is the attach and the reply. Fails with the basis taken after the fence advance (the send pastes into the draft).
- `gate::fence_while_reply_odd`: an input unit queued behind a reply the writer holds in its odd publication section; a `PermissionRequest` taken in, its cutoff read while the reply is odd, the reply released at the `observe` test point after the fence advance: the unit is refused `FenceMoved` with zero input bytes, and the cutoff is present without the reply. A cutoff that waits for an even section and gives none when it finds none fails it.
- `evidence::cutoff_while_publication_odd`: after a completed attach, the binding `SessionStart`'s cutoff read while a reply is odd, the observation after the fence advance succeeding: `session_start` readiness is still recorded with the attach's seq as its basis, a later send opens without `ready`, and `ProbePoint::PositionRead` counts no consistent read between the cutoff and the fence advance (a waiting cutoff fails it).
- `evidence::basis_classes`: agent × evidence kind × host. Claude: `session_start`, `stop_settled`, `post_decision` (through `readiness_mode` override), `owner_asserted`; Codex: the same without `session_start` (its `SessionStart` binds without readiness). The Windows rows through `SRig::on(HostOs::Windows, …)`. Fixtures once with `Input` and once with `Human` as the highest counted position, each with a reply above both (a normal send cannot dispatch before binding, so the `Input`-highest `session_start` case uses a synthetic cutoff through the `cutoff_override` test point; the post-bind kinds use a real send): (Claude, macOS) stores `["input","human"]` and the highest counted position; every other row all three and the reply's position.

Retargeted (coverage kept):
- `gate::each_condition_alone` reply case, `gate::writer_checks` DSR case, `gate::zero_byte_attempt` stale case: `rig.bound(Agent::Codex)`, plus one (Claude, Windows) case each through `SRig::on`.
- `ack::reply_permitted_before_intake`: its three cases on Codex (SF-3 and the non-attribution assertion stay); one more case `claude_released` on `rig.claude()` → `acked`.
- `ack::matcher`: one `Reply` and one `Human` position above the unit's seq per mask.
- Unchanged: `flow::ready`, `evidence::settle_timing`, `ack::positional_anchor` (already Codex); `ack::key_after_send`, `ack::human_during_unit`, `human::open_waits_for_human`, `human::open_rechecks_human`.

Targeted runs: `cargo test -p chaldea-core adapter`, `cargo test -p chaldea-daemon supervisor::send`.

### 6.3 Quint (`specs/thread_input.qnt`, `thread_input_traces.qnt`)

- `CLAUDE.counted` becomes `Set(ClassInput, ClassHuman)` (`thread_input.qnt:536`); `config` gains a Claude `countsReplies` argument so simulation reaches both Claude rows; Codex keeps `ALL_CLASSES` (`:543`). Update the comments at `:289-290` and `vtReply` (`:1110`). `countedLen`, `noOtherWriteAfter`, `open`, and `recheckPasses` already read `cfg.counted`.
- Codex-only, rebased on `readyCodex` (a PTY send after the settled positional turn; `readyCodex` owns input `1`, so these use inputs `2` and `3`): `trace_stale_basis_keeps_queued`, `trace_reply_after_dispatch_not_attributable`, `trace_refused_recheck_reply_after_basis`. `trace_positional_vt_reply_acked` is unchanged.
- New Claude traces on `readyLaunch`: `trace_claude_reply_after_evidence_opens` (`vtReply`, `send`, `open` → `Sending`, dispatch, `writerDone`, `prompt` → `Acked`); `trace_claude_reply_before_dispatch` (`send`, `open`, `vtReply`, `recheckPasses` holds → `Acked`); `trace_claude_reply_after_dispatch_acked` (the Codex trace's contrast).
- `trace_key_write_not_attributable` and `trace_refused_recheck_same_turn_evidence` stay as the Claude `Human` controls.
- `pnpm run traces:write`; then `typecheck`, `traces:check`, `simulate`, `cargo test -p chaldea-core --test quint_traces`.

### 6.4 Capture Build, Procedure, and Record

**Capture build:** the PR's daemon plus an uncommitted patch (nothing of it ships or is tested in CI) that adds:
- a writer-boundary trace of each write: seq, class, `ReplyKind`, the bytes, and the completion outcome; each injected tag needs a `Written` record within a bounded wait, else the run fails as dropped (`WriteRecord` keeps only a byte count, `writer.rs:211`);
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

### 6.5 Canonical-Doc Edits (applied in the implementation PR)

- `docs/mvp-design.md`: :116 and :179 ("VT replies count by default", "VT replies included by default") → the row's counted classes; :176 the gate's counted write follows the row; :184 "and by default a VT reply" → "and, except on (Claude, macOS), a VT reply"; §2.7 table (:312) gains a row "Counted writes" (Claude macOS `input`, `human`; the other rows all three; Windows Claude **unverified** until M2), citing this doc and the record.
- `docs/design/pty-runtime.md`: :325 the default stays `ALL` and (Claude, macOS) excludes `Reply`; :335 "`ClassSet::ALL` for every adapter" → per row; :337 ack attribution per row; D3 (:633) names the exemption and its record.
- `docs/design/supervisor-send.md`: :103 the mask per row; PR10b-P-1 (:359) the reply exception applies to the rows that count replies; PR10b-CL-3 (:375), CL-5 (:377), CL-7 (:379), CL-10 (:382) replies count only on those rows, naming the retargeted and new tests; CL-14 (:386) its reply case runs on Codex; SB5 (:285) "Sends keep `ClassSet::ALL`" → "Sends keep the row's counted classes"; §7 items 1 and 4 (:445, :448) the Codex-only and new Claude traces.
- `docs/design/c1-claude-adapter.md`: a decision row (Claude macOS counts `{Input, Human}`, this doc) and risk rows (late or unsolicited reply, CR-5; trust key recorded late, CR-12).
- `docs/design/input-encoders.md` §2.2: the `Capabilities` listing gains `counts_replies`.
- `docs/design/formal-specs.md`: :31 the counted classes are per adapter row; :150 the reply-after-dispatch trace is Codex-only and the Claude traces ack.
- `docs/design/event-store.md` S15 (:38): the counted classes are per row.

### 6.6 The Late Trust-Key Record (§5)

Likelihood: before `SessionStart` arrives, Claude must take the key, finish the trust dialog, start its session, spawn `sh` and `chaldea hook-emit`, and complete the HTTP intake; the worker only has to run one queued `human_write` store job (`crates/daemon/src/supervisor/send/completion.rs:265`). The race needs the worker to lag by roughly tens of milliseconds; the captures did not show it. The intake facts' `human_running` marks the case. A fix is not local: comparing writer positions in the gate changes `core::input::gate`, the projections and their rebuild equality, `competing`, and Quint's atomic `humanWrite`; making readiness wait for the launch's held human records changes hook-ingest commit order.

Follow-up (the smallest safe fix): before the binding `SessionStart` transaction is submitted, give the worker a bounded wait to commit the Human records up to a writer position proven to precede the intake. This path reuses the facts' `cutoff`, already read before the fence advance (its `Human` position); `human_running` alone shows unsettled work, not which writes preceded intake. `session_bound` and readiness stay in one transaction with the original cutoff, and the open and writer checks stay. If the cutoff or the commit is uncertain, bind and keep the fail-closed behaviour. Tests for both orders: a delayed pre-intake key record lets the send reach `acked` without `ready`; a Human write after intake still leaves zero input bytes.

### 6.7 Implementation-Review Checks

1. No `CountedClasses::ALL` or `ClassSet::ALL` remains on the send path except `ops.rs:265` and the mapping for rows that count replies.
2. The writer guard's `Basis` comes from `Opened`, never from the row a second time.
3. `attribution.rs` drops the `Reply` comparison only through the mask, and the positional branch is untouched.
4. Each retargeted test still fails when its guard is removed.
5. The capture patch is not in the PR's diff.
