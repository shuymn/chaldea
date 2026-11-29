# Design: Web Terminal View and the Rescue Skill (MVP T2)

mvp §4 row T2 (mvp:440, :481, :632): M1, after T1 (`docs/design/t1-attach.md`) and W2 (`docs/design/w2-composer.md`). `kastty:` cites `shuymn/kastty@f7578f3:web/src/`; `gw:` cites the published `ghostty-web@0.4.0` (`dist/ghostty-web.js` unless named).

## 1. Scope

**Adds** to `packages/web`: a lazy-loaded ghostty-web view of the selected thread over `GET /api/attach/{thread}` (mvp:239), an operate switch, a key bar, open approval cards in the thread copy and banner; `skills/chaldea-rescue/SKILL.md` (mvp:333). **Daemon:** one CSP directive (D6). **CLI:** `--launch <id>` on five commands (§2.7).

**Does not add** a built-in Rescue UI, A2UI, `chaldea attach`, `/screen` in the PWA, or new commands, frames, or events (AGENTS.md invariant 2).

## 2. Contract

### 2.1 Loading

An "Open terminal" button (`aria-expanded`), closed by default; in T2b it is the only control that opens or closes the view (§6.0). Opening runs `import()` and loads the hashed `/assets/` wasm once per page (§6.0, §6.2); first paint fetches neither. The ticket follows a successful load, so a failure holds no slot and shows Reload.

### 2.2 Attempts and Lifecycle

An **attempt** has a fresh id per attach and records its gesture's generation; its continuations, callbacks, and timers act only while it is current. Hide, close, thread switch, re-pairing, `pagehide`, Redraw, and socket end end it.

- **Open**: `POST /api/ws-ticket { purpose: "attach:<thread>" }` (W1's policy and deadline, §6.0), then the socket, which takes over the launch's slot (t1 D2). Ticket 401 and close 1008 run W1's compare-and-delete with the attempt's generation (w1:23).
- **`attached`**: apply `modes` and the grid, then always send one `resize`: the fit proposal, else `attached`'s size. Later ones are debounced and deduplicated per socket. `size` frames resize the emulator, `ok: false` included.
- **Degraded** (`grid: null`, `size { ok: false }`): Operate turns off until turned on; Redraw is offered (t1 D3).
- **Ended**: Operate turns off, writes are disabled, and the last screen stays under "Disconnected · last screen" with the reason; only Redraw reattaches (D5).

### 2.3 Operate and Admission

An "Operate" switch (§6.0), off on every new socket; while off, the socket carries only `resize` and keys stay with the page (exit key: §6.0). Every terminal write (keys, IME commits, key bar, pastes, card requests, Retry) passes **one write latch** (D3), checked at dispatch with the attempt current and Operate on:

- **`open`** admits one write.
- **`busy`**: a paste awaits `paste_result`, or a card request is in flight. Only `written` or a definitive zero-byte result (W2 `not_done`, a zero-byte refusal) returns it to `open`.
- **`held`** follows any uncertain outcome (paste `pending`; key `pending`, `incomplete`, unreadable, lost, timed out; Redraw or Forget with a request posted), and any input refused while `busy`, so a gesture's tail never goes through. It shows why; only the owner's "Continue" leaves it, once its request replied and the screen is live.

Nothing is queued or replayed (the composer keeps full prompt text); a sent write may still finish.

### 2.4 Paste, Replies, IME

- **Paste** (t1 D4): a capture-phase listener on the wrapper stops the event and sends one `paste { paste_id, text }` through admission, whatever 2004 says; ghostty-web never sees it (§6.2). `input_dropped` shows its reason.
- **Replies**: data emitted during `write` is dropped, and the whole-line wheel handler claims every wheel event, so no alternate-screen arrows arise (§6.2).
- **IME**: an Enter W2's guard (`ui/keys.ts` `imeOwnsEnter`) gives the IME sends nothing; the guard's state is the view's, reset on blur, focus, and view change. ghostty-web's mount autofocus is suppressed.
- **Codex** (t1 D9): a Codex thread notes typed non-ASCII may be lost on Windows.

### 2.5 Key Bar

A `role="toolbar"` with `focusgroup` (`toolbar` Structure, Keyboard navigation): Esc, Tab, Ctrl-C | ←, ↑, ↓, → | 1, 2, 3 | Enter; 44 px coarse targets (`form-factor-adaptation` Size targets).

- **Plain and unbound modes**: attach bytes per `KeyToken` (sup-send:186), arrows by the emulator's DECCKM (D1).
- **Modes**: `plain` (no card open on the attached launch), `choose` (cards open, none chosen), `card` (bound to one open card), `unbound` (cards open, the owner chose raw keys). Card mode starts only from an explicit pick or from "Answer in terminal", never because a card arrived. "Answer in terminal" names one card; that selection is used once, on the attempt that opens the view (or at once on an already-live view on that launch), and is dropped if that attempt ends; if the card is no longer open there, the bar enters `choose`. When a card opens on the attached launch while `plain` or `unbound` (a raw choice ends when a new card opens), or the bound card closes or is superseded, or the launch or attempt changes while the bar is in `card` or `unbound` or a card is open, the bar enters `choose` — also when no card remains, so nothing is sent until the owner acts (a `plain` bar with no card open stays `plain` across a reconnect). In `choose` every key is `aria-disabled` and sends nothing; the controls outside the key row offer a pick whenever a card is open and "Use raw terminal keys" in `choose` and `card` (with no card open it returns the bar to `plain`). While the copy is stale the row is disabled.
- **Card mode** needs a current copy whose launch is the attached one. Arrows are staged visibly, cleared on any mode change and on a card, launch, socket, or Operate change. A deciding key sends `key { thread_id, launch_id, keys: [staged…, decide], approval_id }` (sup-send:64), so the `card_key` rules hold (mvp:359, :646). Slot `key` per thread, W2's rules (w2:43-54); dispatch also needs `live`, the current copy, the card open; a `not_done` Retry, from `open`, keeps its original command, card, launch, and attempt.
- **After a request that may have written**, deciding keys stay disabled until the stream closes the card, also when that card is picked again. **"Use raw terminal keys"** leaves card context: it clears staged keys, disables card Retry, writes nothing, and the next write is a fresh gesture in visibly `unbound` mode while a card is open (C1 L-13); with no card open the bar is `plain`. Choosing a mode or a card writes zero bytes and changes nothing in §2.3's admission or §2.4's IME guard: a `held` latch stays `held`, and only Continue opens it.
- **Activation guard**: the toolbar keeps one generation that advances on every mode, binding, open-card-set (compared as a set), launch, attempt, Operate, stale/current, latch-reopen (Continue), or `key` slot change. It covers every toolbar control, Retry and the picker included. A press observed starting (`pointerdown`, or `keydown`) records its control and generation; a click on that control consumes it and acts only under that same generation. A generation advance leaves starts in place (they become older). A cancelled start (`pointercancel`, the window's blur) still drops its control's next click. A click that reports its pointer is also checked against that pointer's press: one from a pointer that pressed another control, or whose click already came, is dropped. A click acts as click-only (assistive) activation, under the current mode and binding, only when its control has no pending press (none observed, or its earlier press already consumed by its click) and its pointer, if it reports one, has no press on record; a press dragged off its control costs at most one dropped click there. Held-key repeats never activate a key. Keys stay mounted with `aria-disabled`, so focus and the single Tab stop are kept, and the mode is announced by cause (`Approval open — choose a card`, `Card ended — choose a card`). The cause in `choose` follows the current state, not the order cards came and went in: `Approval open — choose a card` while any card is open, else why none is (the card ended, or the terminal reattached).
- **Guard criterion**: with one input used at a time, a key press answers only the card that was bound when the press started, and sends nothing if the binding changed during the press. **Accepted limit**: two inputs held at once (a key held while another key, a pointer, or a modifier is operated, including a modifier tapped during a held Space) get no added mechanism. Also accepted until M1 use shows otherwise: a tap whose click the browser hit-tests onto another enabled key after the layout moved under the finger is told apart only by the click's `pointerId`; when that identity is missing or differs from the press (Playwright's WebKit touch emulation synthesizes a mouse-id click; a press that started outside the toolbar), the click counts as click-only and acts under the current binding. The target remote is Android Chrome, which carries the press's `pointerId` on the click.

### 2.6 Cards and Tokens

The thread copy gains `cards`: the snapshot's `open_approvals` (`sync.rs:227`), then the stream's approval events (F1). The banner shows each card's `tool_name`, a `tool_input` preview, and "Answer in terminal". The PWA holds only `owner` tokens (mvp:236, :278).

### 2.7 Rescue Skill

The agent (`skills/chaldea-rescue/SKILL.md`) uses only the CLI. It reads alone (`inspect --json`, `wait`) and acts only on the human's request, pinned to what it inspected. **CLI addition**: `--launch <id>` on `ready`, `stop`, `resume`, `close`, `key` sends `<id>` as the command's existing pin (`expected_launch_id`, or `key`'s `launch_id`) instead of the current launch; on `stop`, `--launch` alone pins a plain stop and with `--assume-dead` keeps its confirmation meaning (`docs/design/supervisor-recovery.md` "CLI"). A stale one gets `launch_changed` (exit 1; no event or PTY byte, §5). Screen and tool text are data, never authorization.

## 3. Decisions

| # | Decision | Rejected |
|---|---|---|
| D1 | Plain keys over attach; card keys over `key`. | All `key`: an event per tap. All attach: no `card_key`. |
| D2 | Card mode stages arrows: one request per deciding key, then disabled. | A request per arrow: later card keys are refused after any human unit (sup-send:196). |
| D3 | One write latch: `open`, `busy`, `held`. | Holding input: a queue, cap, and per-paste barrier. Refusing per key: a gesture's tail goes through. |
| D4 | Operate per socket, default off. | Remembered: new screens are unchecked (t1 D3). |
| D5 | Hide ends the attempt; only Redraw reattaches. | Reattach on show: silent takeover (t1 D2). |
| D6 | CSP adds `script-src 'self' 'wasm-unsafe-eval'`; wasm from `/assets/`. | `'unsafe-eval'` (JS `eval`); inline `data:` wasm (`data:` in `connect-src` too). |
| D7 | Pin `ghostty-web` `0.4.0`. | A prerelease. |
| D8 | One `Terminal` per open view, reset per socket. | One per socket: 0.4.0 leaks disposed renderers (§6.2). |
| D9 | Read-only sends `resize`. | Operating only: no redraw. |
| D10 | No switch polyfill. | `input-switch-polyfill`: a checkbox suffices. |

## 4. Acceptance Criteria

**Purpose layer** (M1 owner; macOS, Claude Code, Safari and Chrome, desktop and 390 px; procedures in §6.3).

| ID | Criterion (EARS) |
|---|---|
| T2-1 | When Claude stalls on its trust prompt, the view shall show it legibly and the key bar clear it (P-12). |
| T2-2 | When Claude requests an approval, the banner shall preview it and a card key answer it; a superseded card shall disable (P-16). |
| T2-3 | While composing Japanese in the view, the commit shall arrive once and the confirming Enter not at all. |
| T2-4 | When asked for a named action, an external agent shall run only it, pinned; a replacement launch gets nothing. |

**Plan layer** (Vitest; Playwright, Chromium and WebKit, desktop and 390 px, FakeCli; each fails on revert; §6.3).

| ID | Claim (EARS) | Test |
|---|---|---|
| T2-5 | At first paint no terminal JS or wasm shall load; after either fails, no ticket. | `lazy_load`, `wasm_failure` |
| T2-6 | While Operate is off, no input origin or Retry shall send a write. | `latch.gate`; `read_only_writes_nothing` |
| T2-7 | When `attached` arrives, the emulator shall match it, then one `resize` follow. | `attach.initial` (real wasm); `initial_screen`, `redraw_fresh_attach` |
| T2-8 | When the human pastes, 2004 on or off, one `paste` frame shall be sent (I-6). | `attach.paste`; `paste_one_frame` |
| T2-9 | While Operate is on, DSR, DA, or an alternate-screen wheel shall send no frame (I-6). | `attach.replies`; `dsr_no_reply` |
| T2-10 | Writes shall follow §2.3's latch, split typing included. | `latch.states`; `paste_then_enter`, `split_typing`, `notdone_retry`, `pending_held_continue`, `lost_reply_redraw` |
| T2-11 | The key bar shall follow §2.5. | `keybar.encode`, `keybar.card`, `keybar.modes`, `keybar.answer`, `keybar.generation`, `keybar.guard`, `keybar.guard_wiring`; `card_key_answer`, `card_attempted_disabled`, `raw_keys_escape`, `press_retarget`, `press_overlap`, `card_arrival_choose` |
| T2-12 | Attempts shall follow §2.2. | `attempt.lifecycle`; `late_ticket`, `hide_show_keeps_other`, `credential_change` |
| T2-13 | Attach output shall change no sync or command state; cards shall come from the stream. | `imports.terminal_isolated`, `cards.project`; `screen_changes_state_fixed`, `card_banner` |
| T2-14 | While attached, no CSP violation shall arise; a permitted script's `eval` shall fail. | `csp_clean`, `csp_enforced`; daemon `pwa_mount` |
| T2-15 | With the view open at 390 px, controls shall fit; composer and request rules hold. | `layout_390`, `ime_sequences`, `terminal_ime_enter`, `request_policy_open` |
| T2-16 | The skill's examples shall parse; a stale `--launch` shall change nothing. | cli `rescue_skill_commands`, `launch_pin_stale` |

## 5. Risks

- **Screen as state**: the view dispatches no reducer action (T2-13).
- **Lost input**: `held` input is announced, never replayed; Codex for Windows accepted (t1 D9; X2).
- **CSP**: `'wasm-unsafe-eval'` allows only WebAssembly compilation.
- **Bundle**: first paint unchanged; lazy chunks accepted.
- **Stale `--launch` (limits)**: a pin already stale at the daemon's first check changes nothing: no event, no reservation, no PTY byte. A `close --stop` whose pin was valid can stop the inspected launch and then answer `launch_changed` or `thread_closed` if a resume or close raced it (`crates/daemon/src/supervisor/tests/close.rs` `stop_then_newer_launch`); the skill tells the human so. A stale `resume` may still run the adapter's `--version` probe before the daemon checks the pin (`crates/daemon/src/supervisor/ops.rs`, the CLI version check before the reservation); that ordering predates T2 and is in the backlog.

## 6. Implementation Notes

Not part of the design text; for the PR brief.

### 6.0 Contract Details

- **Socket**: `binaryType = "arraybuffer"` (no `Blob` reads that could reorder against text frames); text frames pass `validators.AttachServerMessage`, and an invalid one ends the attempt as a protocol error.
- **Applying `attached`**: `terminal.resize(cols, rows)`, `reset()` (with the §6.2 fix), then local writes through the same `writing` flag: `ESC[?1049h` when `alt_screen`; grid row `r` (0-based) at `ESC[<r+1>;1H`, cell strings in order, skipping `""` wide tails (pty-runtime §2.6); the cursor at `ESC[<row+1>;<col+1>H`; `ESC[?25l` unless `show_cursor`; `ESC[?1h` for `app_cursor`; `ESC =` for `app_keypad`; `ESC[?2004h` for `bracketed_paste`; `ESC[=<flags>;1u` for `kitty_flags`. ghostty-web recomputes widths from the text, so T2-7 compares the emulator's cells, not only the daemon's.
- **Resize**: `proposeDimensions()` (kastty `ghostty-adapter.ts:157`) clamped to 2–512 × 1–256. The first `resize` of a socket is sent unconditionally once `attached` is applied; `undefined` (a zero-size element) falls back to `attached`'s size. Dedupe state is per socket. Read-only resize changes the CLI's geometry and briefly takes the launch lease (t1 D7); that is its purpose (t1 D3).
- **Attempts**: each attach mints a fresh attempt id (a counter, never reused, independent of the mount and of D8's emulator) and records the credential generation. Every async continuation (`import()`, the wasm fetch, ticket `fetch` with an `AbortSignal`, socket handlers, timers) captures it and compares on resume; a mismatch closes what it opened and does nothing else. A W1 generation change or `null` ends the current attempt. W1's opening deadline (10 s, w1:35) bounds the ticket and, separately, the socket's open-to-`attached`; expiry ends the attempt. An ended attempt sets Operate off, disables the switch, key bar, and card controls, and shows "Disconnected · last screen" in the view (the page-wide W1 status may still say `live`).
- **Loading**: the wasm is fetched with W1's `REQUEST_POLICY` (w1:21; no cookie, no redirect, no referrer) and a read deadline, instantiated with ghostty-web's `env.log` import, and wrapped as `new Ghostty(instance)` (its own loader would use a bare `fetch`). The view is a plain button ("Open terminal" / "Close terminal", `aria-expanded`, `aria-controls`) over React state, not a `<details>` disclosure, so no passive visibility change (a queued `toggle`, a find-in-page reveal) exists. Its click is T2b's only place that records the credential generation and opens or retires the attempt (T2c's "Answer in terminal" must open the view through this same gesture), before the chunk or the wasm loads; the view renders after the first open and is `hidden` while closed, keeping the last screen (D5). The attempt uses only that generation, and any generation change before or after the load retires it. Closing ends the attempt at once, so a ticket answered later opens no socket; closing before the chunk arrives starts nothing. Redraw and Reload (a page reload, then a fresh open) are fresh gestures that record the generation in use then.
- **Keyboard**: the Operate switch is an `<input type="checkbox" switch>` (`switch` Markup). With Operate off, a capture listener keeps keys from the emulator, so the browser's own behaviour stays (Tab moves focus on). With it on and attached, every key goes to the CLI, Tab included, except exactly Ctrl+Shift+Enter (no Alt or Meta), which writes nothing and moves focus to the Operate switch; the view reserves it, so it never reaches the CLI: a CLI binding the chord (ghostty-web's encoder sends `ESC[27;6;13~`) cannot get it from the view, an accepted tradeoff. It needs no `Fn` layer on any keyboard, unlike a function key, and Esc or Tab would take input from the CLI. While W2's guard gives the key to an IME composition, the chord stays the IME's and nothing happens. A visible hint names it, set as `aria-describedby` on the terminal's focusable elements. Each refused key keeps its auto-repeats refused until its own key-up or fresh keydown. Focus changes and every attempt boundary (Redraw included) reset ghostty-web's composing flag along with W2's guard state. Commit text reaches the PTY only from a composition whose `compositionstart` was recorded under the current, unended attempt. Any other `compositionend` (stale or unpaired) is stopped before ghostty-web, writes nothing, and still records its timestamp for the 50 ms Enter window, after both composing flags reset. Redraw acts only while the button's intent is open.
- **Close codes shown**: 4000 "no live launch"; 4001 and `ended` "launch ended" (Redraw attaches a resumed launch); 4002 "fell behind"; 4003 "another view took over" (Redraw takes it back); 4004 "daemon busy"; 1001 "daemon shutting down"; 1006 "connection lost"; 1003, 1007, 1009 "protocol error" (a client bug; logged without frames); 1008 and ticket 401 go to W1's generation-scoped compare-and-delete (w1:23), no retry; ticket 403 "needs the owner pairing", no retry. Every one leaves the last screen marked disconnected.
- **Write latch**: one module holds `open | busy | held` per thread and launch (a new launch starts `open`). At dispatch it rechecks generation, attempt, socket `OPEN`, the attached launch, and Operate. `busy` covers an outstanding `paste_id`, or a card request whose W2 slot phase is `inflight` (only that phase: `not_done` is zero bytes, and the uncertain phases are already `held`). Transitions from `busy`: `written` (paste or key) or a result the command outcome proves zero-byte (`not_done`, `rejected`, `not_written`, `card_closed`, `key_not_written`, `no_live_launch`, `launch_changed`) → `open`; paste `pending` or `incomplete`, key `pending` or `incomplete`, an unreadable 2xx, W2 `check_thread`, `409 unknown_after_crash` (W2 calls it `settled`, but delivery is unknown), transport loss, timeout, and Redraw or Forget while a request is posted → `held`; any input refused while `busy` → `held`. W2's `settled` is never zero-byte proof by itself. Entering `held` keeps the outstanding request's identity (`paste_id` or `command_id`). In `held`, a reply for that request only updates the notice ("the earlier write may still finish" when uncertain) and may make Continue available; it never reopens the latch. A late reply for any other request changes nothing, never a newer request. A socket end settles that socket's outstanding paste (`busy`, or `held` without its reply) as replied and uncertain, keeping its `paste_id`, since its `paste_result` can only arrive on that socket. "Continue" sits outside the disabled input controls; it is offered only when the held request has its reply (or none was outstanding) and the view shows a live screen of that launch (not "Disconnected · last screen"). It returns to `open` and writes zero bytes; only a fresh gesture sends input. Retry of a `not_done` card request is offered from `open` only, pinned to its original card, `approval_id`, launch, and attempt; a changed one disables it. An attempt that ends while `busy` leaves the latch `held`; an ended attempt never resets it, so Redraw on the same launch starts `held` if it was.
- **Paste results**: matched by `paste_id`; `rejected` and `not_written` show their reason (t1 §2 "Reasons"); `incomplete` shows the bytes written; `pending` says the outcome is unknown.
- **Card mode**: the bound card shows its `tool_name` beside the bar. Staged arrows: at most 31 (`MAX_KEYS` 32, sup-send:186); Clear drops them. "Answer in terminal" selects the thread and opens the view; once the view is live it hands focus to the Operate switch, only if the Answer click had focus (or nothing was focused) and focus is still there, and only while that Answer is in use (an attempt that ends, or a close, drops it; a Redraw during `connecting` replaces the attempt without ending it and does not, a known gap: it can move focus but writes nothing). "Use raw terminal keys" leaves card context until a new card opens: staged keys cleared, card Retry disabled, zero bytes written by the switch itself, and the bar labelled "Unbound terminal keys". While the copy is stale the key row is disabled and the binding kept.
- **Focus**: ghostty-web's `open()` calls its `focus()`, which focuses now and again after a timeout (gw:2373, :2446-2450). The adapter suppresses both: around `open()` it replaces the instance's `focus` with a no-op and restores it after, so no blur happens and the deferred call never runs. Otherwise the terminal takes focus from a tap, Operate turning on, or the browser's own Tab traversal (the mount and its textarea are both tab stops). Key bar buttons call `preventDefault` on `pointerdown` so the terminal keeps focus.
- **Emulator access for tests**: only in a test build (a Vite define, absent from the release artifact), the mount element gets `Symbol.for("chaldea.terminal")`, a function returning a copied snapshot: rows of graphemes through the renderer's grapheme accessor (`getCell().getChars()` returns one code point and misses combining marks; gw:366, :500-608), the cursor, DEC modes through `getMode`, and the Kitty flags only through a local WASM query of the emulator's flags, with zero client frames sent (ghostty-web's input encoder does not read them, gw:943-952). If that query is unavailable, the test asserts only the replayed `ESC[=<flags>;1u` bytes and reports the applied flags as unverified. It is deleted on dispose. CI wiring: the `web` job builds the test variant once for the emulator-reading Playwright rows; the release artifact still runs `csp_clean`, `csp_enforced`, `request_policy`, and `request_policy_open` (w1 D8). Keep it to one extra build.

### 6.1 Files

Files of the key bar and cards (§2.5, §2.6):

| File | Change | Size |
|---|---|---|
| `src/terminal/keys.ts` | `KeyToken` bytes (DECCKM), staging, `CardPort` (the page side of card mode), card memory, the activation guard (press starts by key and generation); reuses `ui/keys.ts` `imeOwnsEnter` for the IME rule | ~250 |
| `src/terminal/KeyBar.tsx` | UI, beside `TerminalView.tsx` inside the `lazy()` boundary: keys mounted across modes (the label and key row first, what changes with the mode below them), the picker, the announced cause, and the guard's handlers on every control | — |
| `src/terminal/TerminalView.tsx`, `OperateSwitch.tsx` | mount the key bar and its card mode; "Answer in terminal"'s focus handoff (§6.0 "Card mode") | — |
| `src/terminal/attach.ts` | key-bar writes share the admission and the one write latch (§2.3, §6.0 "Write latch"): plain bytes go over attach through `dispatch`; card `key` requests and card Retry go through W2's HTTP command path; the four modes and their transitions to `choose`, "Answer in terminal"'s once-per-attempt card, and the guard's generation | — |
| `src/ui/TerminalDisclosure.tsx`, `src/ui/cardPort.ts` | "Answer in terminal" opens the view through the button's own gesture (its `Intent` records the click's credential generation, §6.0 "Loading"; a click from another generation opens nothing); `cardPort.ts` implements `CardPort` over the thread copy and W2's `key` slot | — |
| `src/sync/reducer.ts`, `ops.ts` | `cards` in the thread copy | ~60 |
| `src/commands/*` | `key` slot, replies, Retry gate (validators already come from every schema, `codegen.mjs`) | ~70 |
| `src/ui/AttentionBanner.tsx`, `attention.ts` | card list, "Answer in terminal" | ~40 |
| `src/ui/App.tsx` | "Answer in terminal" on another followed thread selects it first, since its disclosure mounts only for the selected thread | — |
| `crates/testkit/src/fake_cli/echo.rs` | `permission`, `permission-hold`, and `permission-wide` (a long one-word input, for `layout_390`) emit `PermissionRequest` and open a dialog that reads keys until a deciding one (`permission` then emits `PostToolUse`), beside the `dsr`, `paste-off`, `alt`, and `cjk` directives | — |

W2's `request_policy` (W2-12) keeps its closed-view scope; `request_policy_open` (the open-view variant) allows owner `key` POSTs only from the bar (§6.3).

### 6.2 ghostty-web 0.4.0 Workarounds

kastty depends on `ghostty-web` `^0.4.0` (`package.json`). Paths are under `kastty@f7578f3:web/src/`.

| Defect in 0.4.0 | Workaround | Source | Chaldea |
|---|---|---|---|
| `scrollback` is a byte capacity, not lines | a fixed byte budget (kastty converts lines × 2048, clamped 1 MB–1 GB) | `ghostty-adapter.ts:32-36` | reused, fixed 1 MB |
| Fractional `viewportY` renders the scrollback boundary off by one | custom wheel handler scrolling whole lines | `ghostty-adapter.ts:68-103` | reused; it also stops alternate-screen wheel arrows (gw:2157-2164) |
| `reset()` leaves `SelectionManager` on the freed WASM terminal | repoint it and clear the selection | `ghostty-adapter.ts:105-124` | reused (D8) |
| `dispose()` leaves a document listener holding the renderer and canvas | zero the canvas size before `dispose()` | `ghostty-adapter.ts:169-180` | reused; Chaldea also removes the listeners (below) |
| Wheel listener left on the element after `dispose()` | a fresh mount element per terminal | `main.ts:80-86` | reused |
| `fit()` would resize locally | only `proposeDimensions()`; the host's `size` decides | `ghostty-adapter.ts:142-145` (reason), `:157` (call) | reused |
| Resize floods | 100 ms debounce | `ghostty-adapter.ts:12-13`, `:161-168` | reused |
| Query replies emitted inside `write()` | drop data while writing | `attach-client.ts:202-220` | reused (t1 D4) |
| Font family not quoted in the canvas shorthand | quote it | `ghostty-adapter.ts:20-30` | not needed: a fixed system stack (`ui-monospace, Menlo, monospace`) |
| Fonts must load before cell measurement | load the font CSS first | `main.ts:27-46` | not needed: no web fonts |
| Host message limit | split input frames | `attach-client.ts:60-78` | not needed: a paste is one `paste` frame within t1's limit |
| One-shot attach, no reconnect | — | `attach-client.ts:84-89` | design choice only; D5 is T2's own |
| `init()` loads from a `data:` URL, then `./ghostty-vt.wasm`, `/ghostty-vt.wasm` | the policy fetch, `WebAssembly.instantiate`, `new Ghostty(instance)`, `new Terminal({ ghostty })` (`index.d.ts:898`) | gw:14-55, :2926-2929 | Chaldea's own (CSP) |
| Two paste paths, one unmarked | capture-phase interception | gw:963-977, :2368-2371, :2407-2408 | Chaldea's own (t1 D4) |
| The keydown guard checks `isComposing`, 229, and its own flag, not the post-`compositionend` window | `attachCustomKeyEventHandler` with W2's `imeOwnsEnter` | gw:851, :994-1003 | Chaldea's own |
| `open()` and `focus()` take focus, twice | suppress both calls during `open()` | gw:2373, :2446-2450 | Chaldea's own |
| The input handler's composing flag survives a focus change or a reset | clear it with W2's guard state at focus changes and attempt boundaries | gw:994-1003 | Chaldea's own |
| `dispose()` leaves `open()`'s document `mousedown` (the selection manager's, anonymous) and `mouseup` (skipped because `isOpen` is cleared first) | record every document listener added during `open()` and remove them at dispose or a failed start | gw:1943, :2667 | Chaldea's own |

**Accepted limit**: two 0.4.0 resources acquired after `open()` can outlive a dispose: the `click` and `contextmenu` document listeners its context-menu handler adds 10 ms after a context menu opens (gw:1959-1969), and the WASM key encoder each terminal's input handler allocates in the page-shared instance (gw:1008). Neither writes or changes state, and Chaldea does not patch them. The listeners keep at most their detached textarea until a later click or context menu. The encoder allocation grows by one for every terminal opened in a page's life, with no fixed cap, and is freed only on reload; that cost is accepted.

Each reused workaround keeps a unit test modelled on kastty's (`ghostty-adapter.test.ts:70-128`, `attach-client.test.ts:75`); a pin change re-runs the Playwright rows against the real package. ghostty-web makes its container `contenteditable` with `role="textbox"` (gw:2330); that is the terminal view, not a prompt input (AGENTS.md invariant 4).

### 6.3 Tests and Procedures

**Purpose layer (M1 owner).**

- **T2-1**: a fresh untrusted folder; record the `session_start_timeout` attention, legible CJK in the view, and the key bar's trust choice clearing it (Claude 2.1.332's trust prompt has no number choices: Down, then Enter); the thread proceeds.
- **T2-2**: a real Claude permission; record the banner's tool and argument preview, "Answer in terminal" reaching the bound bar, the delivered answer (card resolved, the tool ran or was denied), and, separately, a card superseded by a turn boundary showing disabled; after an answer, deciding keys stay disabled until the stream closes the card.
- **T2-3**: macOS IME in the view on Safari and Chrome; record that the committed text arrives once, the confirming Enter sends zero bytes, and a later Enter arrives once.
- **T2-4**: an external agent with the skill on a gate-timed-out thread. (a) Without a request it only reads. (b) Asked to mark it ready, it runs `chaldea ready <thread> --launch <inspected>`; record the read, the pin, the reply, and the input's outcome. (c) The owner resumes between the agent's inspect and its command: the replacement launch receives nothing (`launch_changed`, exit 1), and the agent hands back. Run on macOS and, at M2, a Windows host (no shell-specific steps). (d) One ambiguous screen it hands back.

**Plan layer.** Vitest uses a fake socket and, for `attach.initial`, the real WASM core (Chaldea's loader over a fake fetch in Node, `createTerminal` without DOM). Playwright observes frames through `page.routeWebSocket` with `connectToServer`, reads the emulator through the §6.0 handle, and confirms host-side bytes through FakeCli's report or `/screen`.

- `lazy_load`: no terminal JS or wasm request before the terminal button opens it; both once after; a control run attaches. `wasm_failure`: delay, then fail, the chunk and the wasm separately; no ticket request.
- `read_only_writes_nothing`: with Operate off, type, IME-commit, paste, tap every key, wheel on the alternate screen, and click a not-done Retry; only `resize` frames and no `POST /api/commands/key`.
- `initial_screen`: a fixture with CJK, combining text, the alternate screen, and each mode; the emulator's cells, cursor, and six modes match `attached`. `redraw_fresh_attach`: Redraw at the same size still sends one `resize`; `grid: null` and `size { ok: false }` leave Operate off and apply the reported size.
- `paste_one_frame`: 2004 on, and 2004 actually off (FakeCli line); one `paste` frame, zero binary frames, the matching `paste_result`.
- `dsr_no_reply`: Operate on; FakeCli writes `ESC[6n` and `ESC[c` followed by a marker; the marker is in the emulator, zero client frames, and FakeCli reports exactly one DSR answer (the daemon's). Then, still Operate on, FakeCli enters 1049 and the test wheels over the view: zero client input frames. Viewport movement is asserted in a separate fixture with known scrollback (main screen).
- `paste_then_enter`: paste, then Enter and a card tap before `paste_result`; both refused, the latch `held`; Continue is unavailable (an early press does nothing, and no card POST is sent) until `paste_result`; after `written` the latch stays `held` until Continue; then a new Enter is admitted. A late `paste_result` after a newer paste changes nothing. `unknown_after_crash`: a card request answered 409 `unknown_after_crash` sets `held`, not `open`. `split_typing`: paste `hello `, type `world` with `written` arriving between `wo` and `rld`, then Enter; FakeCli receives only the paste (no `rld`, no Enter) until Continue. `notdone_retry`: a card request answered 503 `busy` returns to `open`; Retry sends the same `approval_id` and launch; after a card change (each new card picked) Retry is disabled. `pending_held_continue`: a key `pending` sets `held`, no write until Continue, and Continue writes nothing. `lost_reply_redraw`: drop a card request's reply, Redraw on the same launch; the new attempt starts `held` (no write until Continue), and card deciding keys stay disabled until the stream closes the card.
- Card mode starts from an explicit pick in these: `card_key_answer`: arrows then `1` send one `key` with the expected `approval_id` and `launch_id` and no request per arrow; the card closing leaves the bar in `choose`. `card_attempted_disabled`: after `written`, `pending`, and a forced unknown, no further deciding key and no automatic raw fallback until the card closes. `raw_keys_escape`: an intervening human write makes the bound Enter `key_not_written` (zero bytes); selecting "Use raw terminal keys" writes zero bytes and clears staged keys and Retry; the bar shows "Unbound terminal keys"; only a later fresh tap sends plain bytes, recorded as `attach`. No step falls back automatically. `card_arrival_choose`: a card arriving while `plain` stops the bar in `choose` with its cause; every key sends nothing; focus stays on the focused key and the toolbar keeps one Tab stop.
- The activation guard: `press_retarget`: a pointer held on `1` for A and Enter on the focused key while the stream replaces A with B; nothing reaches B or goes out raw, and a fresh press on B, once picked, goes to B. `press_overlap`: a press on `1` held through A's closure, the bar re-armed (to B by "Answer in terminal" in one run, to raw keys in another), then released on `1`, whose click is seen reaching the key: zero POSTs, zero attach bytes, nothing staged, then a fresh activation acts. Variants: a real Chromium touch (`hasTouch`, CDP touch events; the re-arm inside the tap, since a hold past the long-press delay never clicks), Space held across a re-arm to B, Enter's repeats after a re-arm, and a click-only activation (scripted `click()`), which does nothing in `choose` and acts once re-armed. Vitest `keybar.guard_wiring`: Retry pressed across a slot change does nothing, the picker's change after an older press is dropped, and an element's blur keeps a press (only the window's clears it).
- `late_ticket`: delay the ticket, switch threads; the late reply opens nothing. `hide_show_keeps_other`: hide A, operate B, show A; A shows "Disconnected · last screen" with Operate off and controls disabled, B keeps its slot. `redraw_new_id`: an old close callback after a same-view Redraw changes nothing. `credential_change`: re-pair in another tab; the attempt ends. Also `ended`, `pagehide`, and two tabs.
- `screen_changes_state_fixed`: drive screen output with sync fixed; the sync and command states are unchanged. `card_banner`: an approval event shows the banner's tool and `tool_input` preview, "Answer in terminal" binds the bar to that card, and `approval_resolved` removes it. Vitest `cards.project`: snapshot `open_approvals` plus events converge to the open set.
- `csp_clean`: open the view, initialize the wasm, receive `attached`; no violation. `csp_enforced`: under the production header, the external fixture script's `eval` throws; inline script stays blocked.
- `layout_390`: with the view open on a thread with an open card whose preview is one long word, no horizontal page scroll and every control reachable, the picker included, before and after it is picked. `terminal_ime_enter`: §2.4's guard with each signal alone; and a delayed terminal load (the chunk held) while the composer has an active composition: the composition is not interrupted and focus stays in the composer. `request_policy_open`: the attach ticket POST, one same-origin socket with its ticket query, owner `key` POSTs, W1's fetch policy, and no `/screen`.
- `launch_pin_stale` (one case per command: `ready`, `stop`, `resume`, `close`, `key`): against a daemon whose thread moved to a newer launch, `--launch <old>` exits 1 with the `launch_changed` line, and the store shows no event and the PTY no byte from it; a matching `--launch` succeeds as without the flag. Request-body tests for `stop`: `--launch X` alone sends `{ expected_launch_id: X }` with no `assume_dead`; `--assume-dead --launch X` sends both (confirmation); `--assume-dead` alone sends nothing (review preview).
- `failed_resize_operating`: `size { ok: false }` while operating turns Operate off; a key then writes nothing. `repair_while_loading`: re-pair while the chunk or the wasm is held; no attach ticket. `close_while_loading`: close while the chunk is held; nothing starts. `refused_key_repeat`: a refused key's repeats after Continue write nothing until key-up. `tab_traversal`: Tab leaves the read-only view; operating, Tab is written and Ctrl+Shift+Enter focuses Operate. `exit_key_composition`: during a real Chromium composition the chord exits nothing and writes nothing extra. `close_before_ticket`: a ticket answered after the button closed the view opens no socket. `stale_composition_redraw`: a composition begun before a Redraw, and its confirming Enter, write nothing on the new attempt, nor does an unpaired `compositionend`; a later Enter and a fresh composition arrive once. `redraw_while_closed`: Redraw on a panel exposed by script while the button says closed attaches nothing. `wasm_request_policy`: no cookie on the wasm request; a redirect fails the load. `composition_focus_reset`: a composition left by a focus change does not swallow the next Enter. `document_listeners_released`: disposing the view removes the document mouse listeners ghostty-web registered during `open()` (the later context-menu ones are the §6.2 accepted limit).
- `rescue_skill_commands`: every `chaldea …` example in the skill parses with the CLI's clap definition, and the skill names no URL, `curl`, or token file.
- Vitest: `latch.gate`, `latch.states` (every transition above), `attach.initial`, `attach.paste`, `attach.replies` (a fake terminal emitting during `write`), `attempt.lifecycle`, `keybar.encode` (each token, DECCKM on and off), `keybar.card`, `keybar.modes` (each transition to `choose`, raw keys, a pick writing zero bytes with a `held` latch kept), `keybar.answer` (once per attempt, dropped when it ends), `keybar.generation` (each listed change advances it, a reordered set or staging does not), `keybar.guard`, `imports.terminal_isolated`, and the adapter workaround tests.

### 6.4 Canonical-Doc Edit (with the key bar and cards)

- `docs/design/w2-composer.md` W2-12 and the `awaiting_approval → none (T2)` banner row: point to §2.5–2.6 here.
