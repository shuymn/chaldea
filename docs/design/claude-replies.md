# Design: Terminal Replies in Claude's Send Gate

A fix to `docs/design/supervisor-send.md` (PR 10b) and `docs/design/pty-runtime.md` D3 for M1. Claude Code 2.1.332 queries the terminal (DA1 `CSI c`, kitty keyboard `CSI ? u`) after its `SessionStart` hook. The VT responder's answers are `Reply` writes after the readiness basis, so the first prompt either stays `queued` until `input_gate_timeout` (the open job's SB3 check, `crates/daemon/src/supervisor/send/driver.rs:586-598`) or is `cancelled` with zero bytes (`WriteSinceBasis`, `crates/pty-runtime/src/writer.rs:709-712`); which one depends only on timing. `sup-send:` cites `docs/design/supervisor-send.md`, `pty:` `docs/design/pty-runtime.md`, `mvp:` `docs/mvp-design.md`.

## 1. Scope

**Changes:** one capability column, `counts_replies`, false on both Claude rows and true on both Codex rows; every place that applies the counted classes reads it (§2.3).

**Does not change:** what the writer records or answers (every reply is still written, logged, and classed `Reply`); the store schema (the annex already stores the mask); Codex behaviour; card keys (`{Human}`); the positional anchor (SB5); the input state machine; `GET /api/adapters`.

## 2. Contract

### 2.1 Counted Classes per Row

`counted` is the set of origin classes whose writes after a readiness basis close the gate, refuse a dispatch, or make an ack non-attributable.

| Row | `counts_replies` | `counted` |
|---|---|---|
| Claude, macOS | false | `{Input, Human}` |
| Claude, Windows | false | `{Input, Human}`; conhost answers DSR and DA itself and swallows OSC 10/11 (pty:373, `docs/architecture.md:64`), so those replies never reach the log on any mask; the daemon's responder answers kitty |
| Codex, macOS and Windows | true | `{Input, Human, Reply}` (`ClassSet::ALL`) |

**Why a reply cannot deliver a prompt for Claude.**
(a) The daemon writes a reply only to answer a query the CLI sent; no caller can submit one (pty:341). Every reply begins with ESC and contains no CR or LF, so it cannot submit a prompt. A prompt it changed fails `prompt_matches`, and the input ends `unconfirmed`, never resent.
(b) Claude 2.1.332 consumed its post-`SessionStart` DA1 and kitty replies with no effect on its composer: the prompt sent after `chaldea ready` was recorded exactly.
(c) A reply counted for ack would leave the first prompt `unconfirmed` whenever a startup reply lands between dispatch and `UserPromptSubmit`.
(d) The rule is per adapter because pty D3 requires evidence per CLI, and Codex has none. Reverting is one column.

### 2.2 Where the Mask Lives

- **Source:** `Capabilities::counts_replies()` (`crates/core/src/adapter.rs`). The daemon maps it once to `CountedClasses` (store) and `ClassSet` (writer).
- **Stored:** every `readiness_observed` carries `EventAnnex::Readiness(WriteBasis { position, counted })` (`crates/daemon/src/store/annex.rs:36-40`). `position` = `last_started(counted)` at the evidence's intake. The schema `CHECK` already accepts `["input","human"]` (`crates/daemon/src/store/schema.rs:88-90`).
- **Carried:** the open job compares with the stored mask (`driver.rs:590-596`, unchanged), returns it in `Opened`, and the writer's `Guard.basis.counted` is that mask. The basis and its first-permission check always use one mask.
- **Ack:** attribution reads the launch's row (`SendLaunch.caps`, or `capabilities(agent, host_os)` in the hook path).

### 2.3 Sites That Hardcode Every Class Today

| Site | Today | Change |
|---|---|---|
| `crates/daemon/src/supervisor/send/hooks.rs:293` (via `probe.rs:56-59` `IntakeFactsV1::position`) | hook evidence position = max over all classes | max over the row's `counted` |
| `hooks.rs:269` (`Events::readiness`) | annex `CountedClasses::ALL` | the row's mask |
| `driver.rs:389-391` (settle pass) | max over all classes | max over `counted` |
| `driver.rs:476` (`readiness_in`, settle and `ready`) | annex `CountedClasses::ALL` | the mask passed in with `position` |
| `crates/daemon/src/supervisor/send/commands.rs:277` (`ready_op`) | `last_started(ClassSet::ALL)` | `last_started(counted)` |
| `driver.rs:757-760` (send `Guard`) | `counted: ClassSet::ALL` | `Opened`'s mask |
| `crates/daemon/src/supervisor/send/attribution.rs:121` (`written_alone`) | `f.at(Reply) < s` always | only when `counted` has `Reply` |

**Unchanged:** `driver.rs:590-596` and `writer.rs:709-712` already apply the mask they are given. `commands.rs:469-472` (card keys, `{Human}`). `attribution.rs:107-110` (positional: `Reply` never counts, SB5). `crates/daemon/src/supervisor/ops.rs:265` (`Published.reference` over all classes: the positional anchor, compared only with `Input` and `Human`).

## 3. Decisions

| # | Decision | Rejected |
|---|---|---|
| D1 | Claude rows count `{Input, Human}`; Codex rows count every class. | One global set for all adapters: D3 needs evidence per CLI, and Codex has none. |
| D2 | One mask at every use: hook, settle, and owner-asserted bases, the open job, the writer guard, and ack attribution. | Exempting replies from `SessionStart` evidence only, with ack strict: §2.1 (c). |
| D3 | The writer guard takes the mask the basis was stored with. | A hardcoded `ALL`: the writer still cancels case 2. |
| D4 | The mask is a capability column, not exposed on `/api/adapters`. | A configuration file (input-encoders F13); an API field no client acts on (c1 D12). |
| D5 | The basis keeps its intake-time meaning (SB3). | Re-sampling it when only `Reply` advanced: no fix for the writer-side cancel, and SB3 changes. `Sending → Queued` on a reply-only refusal: forbidden (mvp:535). |

## 4. Acceptance Criteria

**Purpose layer** (M1 owner, macOS, real Claude Code; Windows at M2; procedure §6.4). These runs are the D3 evidence record, kept in `fixtures/claude/<version>/vt-replies/README.md`.

| ID | Criterion (EARS) |
|---|---|
| CR-1 | When the owner sends a first prompt from the PWA composer to a Claude launch in a fresh folder after the trust prompt is answered, the input shall reach `acked` without `chaldea ready` or a re-send, and Claude shall record the prompt exactly. |
| CR-2 | When `chaldea spawn --prompt` starts Claude in a trusted folder, the input shall reach `acked` without `chaldea ready` or a re-send, and Claude shall record the prompt exactly. |
| CR-3 | When CR-1 and CR-2 run, the writer's origin log shall show at least one `Reply` write after the `SessionStart` intake position and before the input unit's seq. |
| CR-4 | If an unsolicited DA1 or kitty reply reaches Claude's idle composer before a prompt, then the input shall end `acked` with the exact prompt or `unconfirmed`, never resent; the record states which. |

**Plan layer** (Rust FakePty and Quint, CI macOS and Windows; §6.2, §6.3). CR-5 and CR-6 fail on today's code.

| ID | Claim (EARS) | Test |
|---|---|---|
| CR-5 | When a Claude launch's replies to kitty and DA1 queries are written after its `SessionStart` basis, the next send shall be written and `acked`. | `gate::claude_replies_after_basis` |
| CR-6 | When those replies start between the open job and the unit's first permission (`spawn --prompt`), the input shall be written and `acked`. | `gate::claude_replies_before_dispatch` |
| CR-7 | If a `Human` write starts after a Claude basis, then the input shall stay `queued` (open job) or end `cancelled` (writer), with zero bytes. | `gate::claude_human_before_dispatch`; `human::open_waits_for_human`, `open_rechecks_human` |
| CR-8 | If a reply starts after a Codex launch's basis, then the input shall stay `queued` or end `cancelled` with zero bytes. | `gate::each_condition_alone`, `writer_checks`, `zero_byte_attempt` on Codex |
| CR-9 | If a reply starts after a Claude input's dispatch and before the hook's intake, then the hook shall ack it; a `Human` write shall not. | `ack::reply_permitted_before_intake` (Claude case); `key_after_send`, `human_during_unit` |
| CR-10 | Every Claude `readiness_observed` shall store `counted: ["input","human"]` with `position` = the higher of the two classes, and every Codex one all three classes. | `core::adapter` table test; `evidence::basis_classes` |
| CR-11 | Quint traces and simulation shall pass with Claude counting `{Input, Human}`, Codex refusing on replies, and Claude acking. | `pnpm run traces:check`, `simulate`, `quint_traces` |

## 5. Risks

- **Late or unsolicited reply.** A reply written after the CLI's query timed out, or answering a query that reached the terminal from another program's output, lands at the composer. Which replies are written does not change; only whether a send waits for them does. A reply that altered the composer makes the prompt fail `prompt_matches`, so the input ends `unconfirmed`, never resent. D4 of pty keeps a reply out of a unit. An ESC parsed as a key could change the composer's mode before the submit (the same residual class as sup-send L-11). CR-4 probes this.
- **Claude version changes.** Another version may query differently or consume replies differently. The record names its version; the M1 and M2 checklist runs (CR-1, CR-2) repeat on the pinned version, and the revert is one column.
- **Windows not captured.** The Windows Claude row is unverified until M2 runs CR-1 to CR-4 there. A conhost reply inside a paste body is outside the log on any mask (`docs/architecture.md:64`), so a changed prompt ends `unconfirmed`.
- **Codex later sends.** Codex PTY sends after real hooks (PR 14) may hit the same refusals; exempting them needs a Codex capture.

## 6. Implementation Notes

Not part of the design text; for the PR brief.

### 6.1 Files

- `crates/core/src/adapter.rs`: `counts_replies: bool` in `Capabilities::new` and the four rows; `counts_replies()`; the row test asserts each row.
- `crates/daemon/src/supervisor/send/`: one helper `counted(caps) -> CountedClasses` next to `classes` (`driver.rs:503`); `IntakeFactsV1::position(counted)` replaces `position()` (probe.rs:56-59, its doc comment included); `readiness_in` takes `counted` beside `position`; `Opened` gains `counted: ClassSet`; `attribute` takes the row's `CountedClasses` (callers in `hooks.rs` have `self.host_os`).
- No change to `crates/pty-runtime`, the store schema, or `IntakeFactsV1`'s stored form (it already keeps `last_started` per class).

### 6.2 Tests

New (each seen failing on the parent commit, then passing):
- `gate::claude_replies_after_basis` (case 1): `rig.claude()`, the child emits `\x1b[?u\x1b[c`, wait until both replies are in `child.input()`, send, two passes → `sent`; then a matching `UserPromptSubmit` → `acked`. Today: `queued`.
- `gate::claude_replies_before_dispatch` (case 2): `rig.spawn(Agent::Claude, Some("hello"))`, `before_submit` emits the same queries and waits for their replies, then paste on and `SessionStart` → `sent`, then `acked`. Today: `cancelled` (`WriteSinceBasis`).
- `gate::claude_human_before_dispatch`: `before_submit` submits a `Key` unit to the launch's session, so it is permitted before the input unit → `cancelled`, the input's text absent from `child.input()`. Removing `Human` from the guard's mask fails it.
- `evidence::basis_classes`: for Claude, the `SessionStart`, settle, and `ready` bases store `["input","human"]` and a position equal to `max(input, human)` while a reply is above it; for Codex, all three and the reply's position.

Retargeted (coverage kept):
- `gate::each_condition_alone` reply case, `gate::writer_checks` DSR case, `gate::zero_byte_attempt` stale case: `rig.bound(Agent::Codex)` instead of `rig.claude()`; the DSR mechanism is unchanged.
- `ack::reply_permitted_before_intake`: its three cases on `rig.bound(Agent::Codex)` (SF-3's odd-section publication and the non-attribution assertion stay); one more case `claude_released` on `rig.claude()` with the same release → `acked`.
- Unchanged, already Codex: `flow::ready`, `evidence::settle_timing`, `ack::positional_anchor`. Unchanged, Claude `Human` controls: `ack::key_after_send`, `ack::human_during_unit`, `human::open_waits_for_human`, `human::open_rechecks_human`.

Targeted runs: `cargo test -p chaldea-core adapter`, `cargo test -p chaldea-daemon supervisor::send`.

### 6.3 Quint (`specs/thread_input.qnt`, `thread_input_traces.qnt`)

- `CLAUDE.counted` becomes `Set(ClassInput, ClassHuman)` (`thread_input.qnt:536`); `config` keeps `ALL_CLASSES` for Codex (`:543`); the comment at `:289-290` names both sets. `countedLen`, `noOtherWriteAfter`, `open`, and `recheckPasses` already read `cfg.counted`; `vtReply`'s comment (`:1110`) says the reply counts only where `counted` has it.
- Codex-only now, rebased on `readyCodex` (a PTY send after the settled positional turn): `trace_stale_basis_keeps_queued`, `trace_reply_after_dispatch_not_attributable`, `trace_refused_recheck_reply_after_basis`. `trace_positional_vt_reply_acked` is unchanged.
- New Claude traces on `readyLaunch`: `trace_claude_reply_after_evidence_opens` (`vtReply`, `send`, `open` enabled → `Sending`, dispatch, `writerDone`, `prompt` → `Acked`); `trace_claude_reply_before_dispatch` (`send`, `open`, `vtReply`, `recheckPasses` true, dispatch writes → `Acked`); `trace_claude_reply_after_dispatch_acked` (the contrast of the Codex non-attribution trace).
- `trace_key_write_not_attributable` and `trace_refused_recheck_same_turn_evidence` stay as the Claude `Human` controls.
- Regenerate with `pnpm run traces:write`; run `typecheck`, `traces:check`, `simulate`, and `cargo test -p chaldea-core --test quint_traces`.

### 6.4 Live Procedure and the Evidence Record

macOS, the Claude version installed (2.1.332 at the time of writing), a daemon built from the PR with a capture-only trace of every `WriteRecord` (seq, class, `ReplyKind`, bytes) and of each stored basis, not committed.

1. Trusted folder: `chaldea spawn --prompt "<P>"` (CR-2). Record the replies' seqs, the `SessionStart` intake position, the input unit's seq, the `UserPromptSubmit` prompt, and the input's states.
2. Fresh folder: answer the trust prompt from the terminal view, then send from the PWA composer (CR-1). Record the same.
3. CR-4: with Claude idle at its composer, write `\x1b[?6c` and `\x1b[?0u` through the attach WebSocket as one frame each; read `GET /api/threads/{id}/screen`; run `chaldea ready` (the attach write closed the gate); send a prompt. Record the screen, the recorded prompt, and the input's end state.
4. Commit the scrubbed record (paths `/work/…`) as `fixtures/claude/<version>/vt-replies/README.md`, with no `<Event>-<n>.json` files, so neither fixture loader reads it. If step 3 ends `unconfirmed` or shows stray text, the record says so and the PR reports it.

### 6.5 Canonical-Doc Edits (applied in the implementation PR)

- `docs/mvp-design.md`: :116 and :179 ("VT replies count by default", "VT replies included by default") → the adapter's counted classes (Claude: no replies); :176 the gate's counted write follows the row; :184 "and by default a VT reply" → "and, for Codex, a VT reply"; §2.7 table (:312) gains a row "Counted writes": Claude `input`, `human`; Codex all three; evidence this doc and the record.
- `docs/design/pty-runtime.md`: :325 the default stays `ALL` and Claude rows exclude `Reply`; :335 "`ClassSet::ALL` for every adapter" → per row; :337 ack attribution per row; D3 (:633) names the Claude exemption and its record.
- `docs/design/supervisor-send.md`: :103 the mask per row; PR10b-CL-3 (:375), CL-5 (:377), CL-10 (:382) state replies count only on Codex and name the retargeted and new tests; §7 items 1 and 4 (:445, :448) name the Codex-only and new Claude traces.
- `docs/design/c1-claude-adapter.md`: a decision row (Claude counts `{Input, Human}`, this doc) and a risk row (late or unsolicited reply, CR-4).
- `docs/design/input-encoders.md` §2.2: the `Capabilities` listing gains `counts_replies`.
- `docs/design/formal-specs.md:31` and `docs/design/event-store.md` S15 (:38): the counted classes are per adapter.

### 6.6 Implementation-Review Checks

1. No `CountedClasses::ALL` or `ClassSet::ALL` remains on the send path except `ops.rs:265` and Codex's mapping.
2. The writer guard's mask comes from `Opened`, never from the row a second time.
3. `attribution.rs` drops the `Reply` comparison only through the mask, and the positional branch is untouched.
4. Each retargeted test still fails when its guard is removed.
