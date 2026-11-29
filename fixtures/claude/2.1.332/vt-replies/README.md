# Claude Code 2.1.332: VT replies at the send gate (live record)

The evidence record of `docs/design/claude-replies.md` §4 (CR-1 to CR-5) and of
`docs/design/pty-runtime.md` D3 for the (Claude, macOS) row's `counts_replies = false`.
Captured on 2026-11-28 on macOS with a real `claude` 2.1.332 (`claude --version`:
`2.1.332 (Claude Code)`), launched by the daemon of branch `feat/claude-replies` (the
(Claude, macOS) row counting `input` and `human`), and repeated for a partial M1 rerun on
2026-11-29 (Runs 1b, 2c, and 4b) with the daemon of `main` at 4368bc5; both used the
capture patch of `docs/design/claude-replies.md` §6.4, which is not committed: a
writer-boundary trace of each write (seq, class, origin or `ReplyKind`, the bytes, the
outcome), each hook's `IntakeFactsV1`, each stored basis, each input's completion, and a
reply injector that queues DA1 `ESC [ ? 6 c` and kitty `ESC [ ? 0 u` on the responder's
reply lane at one point (`pre_unit`, `post_unit`, or `idle`) and fails the run as dropped
unless each has a `Written` record within 2 s. The 2026-11-29 runs used the same patch,
its two print statements moved to where the code now takes the basis and the intake facts.

This directory holds no `<Event>-<n>.json`, so no fixture loader reads it. Paths are
scrubbed: the fresh folders are `/work/fresh-1` and `/work/fresh-2`; the trusted folder of
Runs 1, 3, and 4 is `/work/fresh-1` after Run 2a trusted it; the 2026-11-29 runs used
`/work/fresh-3`, fresh for Run 2c and trusted for Runs 1b and 4b. Runs 1, 2, and the controls
shared one daemon, as did Runs 1b and 2c; `pre_unit`, `post_unit`, `idle`, and Run 4b each had
their own daemon and state directory. "Exactly" means the `UserPromptSubmit` prompt equals
`expected_prompt` (for these ASCII texts, the text itself), submitted once.

## Summary

| Run | Criterion | Result |
|---|---|---|
| 1, 1b. Trusted folder, `spawn --agent claude --prompt "say ok"` | CR-2, CR-3 | pass (both): `acked`, no `ready`, one dispatch, recorded `say ok` |
| 2a, 2b, 2c. Fresh folder, trust answered with `chaldea key <t> down enter`, PWA composer `say hi` | CR-1, CR-3 | pass (all): `acked`, no `ready`, one dispatch, recorded `say hi` |
| 3. `pre_unit`, `post_unit`, control (`reply yes`, then `reply no`) | CR-4 | pass |
| 4. `idle` injection; Human control through attach | CR-5 | pass; the Human control ends `unconfirmed` as expected (L-2) |
| 4b. `idle` injection (no Human control), `send "say yes"` | CR-5 | pass |

- **Reply families seen** (writer trace, every startup run): OSC 11 background colour
  (`ReplyKind::Color { index: 257 }`, `ESC ] 11 ; rgb:1e1e/1e1e/1e1e BEL`), DA1
  (`ESC [ ? 6 c`), kitty keyboard (`ESC [ ? 0 u`). No other kind appeared.
- **Late trust-key records** (the trust key's `human_write` committed after
  `readiness_observed`): 0 of 3 fresh-folder runs.
- **Unexpected submissions** (a `UserPromptSubmit` with no dispatch of its prompt): 0 in
  every run.

## Run 1: trusted folder, `spawn --prompt` (CR-2, CR-3)

Writer and intake order (`last_started` is `[input, human, reply]`):

| Step | Record |
|---|---|
| `SessionStart` intake (ordinal 1) | `last_started [0,0,0]`; basis `position 0`, `counted ["input","human"]` |
| writer seq 1 | reply OSC 11, `Written` |
| writer seq 2 | reply DA1, `Written` |
| writer seq 3 | reply kitty, `Written` |
| writer seq 4 | reply DA1, `Written` |
| open | `Basis { seq: 0, counted: {Input, Human} }` |
| writer seq 5 | input unit `ESC[200~` `say ok` `ESC[201~` `CR`, `Written` (the only dispatch) |
| `UserPromptSubmit` intake (ordinal 2) | `last_started [5,0,4]`, inflight position 5, written, not competing |
| hook prompt | `say ok`; attributed; input `queued → sending → sent → acked` |

CR-3: DA1 (2, 4) and kitty (3) satisfy `intake.last_started[Reply] (0) < reply.seq < input.seq (5)`.

Before this change this order (every reply before the open) kept the input `queued` until
`input_gate_timeout` (diagnosis case 1); a reply between the open and the dispatch is what
cancels it (case 2).

Run 1b had the same writes in a different order against the intake: OSC 11 (seq 1) and DA1
(seq 2) before the `SessionStart` intake (`last_started [0,0,2]`, basis `position 0`), kitty
(seq 3) and DA1 (seq 4) after it, the open at `Basis { seq: 0 }`, and the unit at seq 5
(`UserPromptSubmit` intake `[5,0,4]`, attributed, `acked`). CR-3: kitty 3 and DA1 4 satisfy
`2 < reply.seq < 5`.

## Run 2: fresh folder, trust key, PWA composer (CR-1, CR-3)

The screen showed the trust dialog (`❯ No, exit` / `Yes, I trust this folder`, no numbers);
`chaldea key <t> down enter` answered it (`written`, 4 bytes). The writer and intake order was the
same in all three fresh-folder runs:

| Step | Record |
|---|---|
| writer seq 1–4 | replies OSC 11, DA1, kitty, DA1 (before the trust answer) |
| writer seq 5 | `Key` unit `ESC[B` `CR`, `Written` |
| `SessionStart` intake (ordinal 1) | `last_started [0,5,4]`, `human_running false`; basis `position 5`, `counted ["input","human"]` |
| writer seq 6 | reply DA1, `Written` (after the intake) |
| open | `Basis { seq: 5, counted: {Input, Human} }` |
| writer seq 7 | input unit `ESC[200~` `say hi` `ESC[201~` `CR` (PWA composer, origin `pwa`), the only dispatch |
| `UserPromptSubmit` intake (ordinal 2) | `last_started [7,5,6]`, inflight position 7, written, not competing |
| hook prompt | `say hi`; attributed; `queued → sending → sent → acked` without `ready` |

CR-3: DA1 seq 6 satisfies `4 < 6 < 7`. Before this change this order kept the input `queued`
until `input_gate_timeout` (diagnosis case 1). In Run 2c the durable events were `human_write`
(key) at event seq 5, then `session_bound` 6 and `readiness_observed` (`session_start`) 7: the
key's record precedes the evidence. None of the three runs fell inside §5's trust-key window.

## Run 3: timing windows (CR-4)

Same trusted folder, `spawn --prompt "reply yes"`, then, after the turn's `stop_settled`, a
snapshot of the idle composer and `send "reply no"`. Every run's prompts were recorded
exactly, each by one `UserPromptSubmit` after one dispatch.

| Run | Injection | First input | Follow-up |
|---|---|---|---|
| control | none | `acked` | `acked` |
| `pre_unit` | after the open job, before the unit's submission: DA1 seq 5, kitty seq 6, both `Written` before the unit dequeued; unit seq 7 | `acked` (open basis `seq 0`, `{Input, Human}`) | `acked` |
| `post_unit` | after the unit (seq 5) completed `Written`, at the start of the next hook's intake, held until written: DA1 seq 6, kitty seq 7 | `acked`; the held intake was the `UserPromptSubmit` (ordinal 2) with `last_started [5,0,7]`, so `input.seq 5 < reply.seq ≤ intake.last_started[Reply] 7`, attributed | `acked` |

The idle composer after the first turn was the same in all three runs: an empty `❯ ` line,
cursor at row 36, column 2, visible; modes `bracketed_paste: true`, `alternate_screen: true`.
A first control attempt is not used for the comparison: after its first turn Claude showed
its "Teach auto mode about your environment?" dialog, which was answered with `escape`
followed by `ready`, so its follow-up `reply no` was recorded exactly but ended `unconfirmed`
(the key competes with the turn, supervisor-send L-2). The dialog did not appear in the
control, `pre_unit`, or `post_unit` runs above.

## Run 4: idle composer (CR-5)

A launch in the trusted folder, no prompt, its startup replies done (writer seq 1–4: OSC 11,
DA1, kitty, DA1; `SessionStart` intake `[0,0,2]`). The screen was read, then the `idle`
injector wrote DA1 seq 5 and kitty seq 6 (both `Written`) with no attach, key, or `ready`;
three seconds later the screen was read again.

- The two screen snapshots were identical line for line (composer
  `❯ Try "fix lint errors"`, the placeholder; cursor row 36, column 2; same modes).
- `send "say hi"`: open basis `seq 0`, `{Input, Human}`; one dispatch (seq 7); one
  `UserPromptSubmit` with `say hi`; `acked`.

Run 4b repeated it with startup writes up to seq 4 and the same injection (DA1 seq 5, kitty
seq 6, `Written`): the snapshots before and after were identical (the placeholder
`❯ Try "create a util logging.py that…"`, cursor row 36, column 2, same modes), and `send "say yes"` was one dispatch (seq 7), one
`UserPromptSubmit` with `say yes`, attributed, `acked`. Its Human control was not repeated.

Human control: the same bytes (`ESC[?6c` then `ESC[?0u`) as one binary frame on the attach
WebSocket (writer seq 5, origin `Attach`, class `Human`), the screen again unchanged, then
`ready` (basis `position 5`, `{input, human}`) and `send "say hi"`: one dispatch (seq 6), one
`UserPromptSubmit` with `say hi` (recorded exactly), not attributable, the input
`unconfirmed`, as expected for a human write after the last turn start (L-2).

## Limits

- Reply kinds other than OSC 11, DA1, and kitty (DA2, DSR, DECRQM, CSI t, other OSC colour
  queries) were neither seen nor injected; `docs/design/claude-replies.md` §2.1 (a) holds for
  them.
- Run 3 ran once, Runs 1 and 4 twice, and Run 2 three times; the trust-key race (§5, §6.6)
  was not seen in the 3 fresh-folder runs.
- The 2026-11-29 repeat ran neither CR-4 (Run 3's windows) nor CR-5's Human control; their
  only record is the 2026-11-28 capture.
- Windows (M2) is not covered: the (Claude, Windows) row keeps counting replies.
