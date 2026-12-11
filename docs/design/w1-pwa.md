# Design: PWA Base and Read Path (MVP W1)

`docs/mvp-design.md` §4 row W1 (mvp:438, :481, :608-609): PR 18, M1.

## 1. Scope

**Adds** `packages/web` (React, Vite, Tailwind), decoder, PWA handler, pairing, sync, list, conversation, Events, JS CI, a `chaldea open` check. **Leaves** commands to W2, the terminal to T2, blobs and A2UI surfaces to Deferred (mvp:447).

## 2. Contracts

### 2.1 Mount and Build

- **Routes** (http:230): `GET /` → `index.html`; `GET /assets/{*path}` → an exact embedded file of an allowlisted type, else 404. This handler's responses carry `nosniff` and `Cross-Origin-Resource-Policy: same-origin`.
- **`/` headers**: `Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws://<host>; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; require-trusted-types-for 'script'; trusted-types 'none'` (`<host>`: validated `Host`, lowercased; mvp:228); `X-Frame-Options: DENY`; `Referrer-Policy: no-referrer`; `Cross-Origin-Opener-Policy: same-origin`.
- **Caching** (http:624): errors and `/` `no-store`; hashed assets `max-age=31536000, immutable`.
- **Embedding**: the daemon's std-only `build.rs` regenerates the asset table from `CHALDEA_WEB_DIST` (absolute or workspace-relative), tracking it and every file; an invalid value fails the build. `Mounts::mvp()` keeps both routes `Mount::unimplemented` (501, http:217); production swaps in `Mount::read` over a non-empty table passed to the handler.
- **Release**: owner binaries on both hosts come from one command (Vite build, then `cargo build --release` with the variable); per non-docs change, each packaged binary is smoked for `/` and every embeddable asset (source maps skipped), its unset rebuild for 501; only macOS Playwright checks `index.html`'s references. Interactive `chaldea open` first checks `GET /` (no Bearer): 501 reports the missing PWA and exits 1 before minting; others keep their path; `--print-url` skips it.

### 2.2 Pairing and Credential

The page removes `#pair=<code>` with `history.replaceState` before the exchange (mvp:289). Requests use fixed relative paths, Fetch mode `cors` (POSTs under `no-referrer` then send the real `Origin`), and `redirect: "error"`. The token travels only in `Authorization`; the socket tickets (events, and the terminal view's attach, `docs/design/t2-terminal.md` §2.2) are the only secrets in a query string; diagnostics omit URLs, bodies, and headers.

IndexedDB holds `{ generation (UUID), token }`. A 401 deletes it only when the stored generation is the request's (one compare-and-delete transaction); a losing 401 adopts the newer generation silently. After a committed replacement or deletion, other tabs reread and retire the old generation's responses and socket. A failed or ambiguous pairing keeps a valid credential; with none, the page asks for a fresh link.

**Assumption** (daemon-lifecycle:129-133): one OS account; the origin is not an authenticated server. Reopen on a shared host.

### 2.3 Sync Client

A pure reducer `(State, Action) → (State, Effect[])` holds sync state.

- **Followed set** (= subscriptions, http:474): `host`, the selected thread, up to 64 open threads, visible first in list order, recomputed when scrolling settles (while the list itself is hidden, its last rows on screen count as visible), evicting hidden ones only for newly visible ones. Unfollowing drops the copy, aging its requests.
- **F1 both ways** (formal-specs:325): host owns membership and `closed`; a valid thread copy owns axes and attention; initial `task_state` comes from registration. Unfollowed rows label host values "last known" or "unavailable".
- **Rules**: formal-specs §7.1, §7.4 (:224-240, :339). A thread 404 removes copy, selection, and row for the epoch; a `host` 404 is an error.
- **Socket**: every `open` makes earlier requests older, resets announced heads, subscribes the full set, and makes streams and pending history due; callbacks bind to it. `hello` sets the socket's epoch only; heads count in the held epoch, merged by max for followed ids, omissions ignored (http D15). Only a current successful forward response sets the epoch; a backward resync waits for a later forward issue.
- **Scheduling**: host, displayed, others; four reads at most, ticket outside; 10 s timeout.
- **Failures**: forward 408, 503, and network errors stay due, backing off to 30 s (honouring `retry_after`). Bodies over 16 MiB are refused unparsed: pages retry smaller; a snapshot or event that large shows an error naming the limit. Other failures keep the last good copy and show a retry, never looping.
- **Status** (mvp:220), judged on `host` and selected-thread forward reads: `connecting` before contact (unless `offline`), `live` (`hello`, reads reach the daemon), `offline` (socket down, reads or ticket POST fail in transport), else `updates paused`; outside `live` the page sends no command; send, ready, and the input commands also need a current copy of their thread in the socket's epoch, while stop and resume use the latest valid copy (`docs/design/w2-composer.md` §2.2); drafts stay editable. "Last synced" marks a current forward read completing catch-up of every followed stream not in error; outages keep it. State is in memory.

### 2.4 History Window

The displayed thread has one contiguous window (2,000 events, 16 MiB) at or below the cursor, filled by backward reads; selection loads the newest page once the cursor is known. Attached (ending at the cursor), live events append and the oldest drop past the cap. "Older" ("Load older" in the conversation) reads before the first retained seq; past the cap the newest drop, detaching it. "Newer" ("Load newer") reads `n = min(limit, cursor − last)` events (`before_seq = last + n + 1`), reattaching at the current cursor; "Jump to latest" reloads the tail of a detached window. A bound snapshot resets an attached window to the new tail and keeps a detached one; `CursorAhead` discards and reloads it, aging its history requests; an epoch switch drops it.

### 2.5 Rendering

The decoder mirrors `TypedEvent::decode` (`event.rs:216-229`) against the Rust-exported `SCHEMA_VERSION`; each generic case renders as "unknown event" without failing a page (mvp:58). Validators are Ajv 2020 standalone code (no `eval`) with explicit formats.

Three surfaces each scroll by themselves: the list, the selected thread's conversation, and its terminal surface (`docs/design/t2-terminal.md` §2.1). Under 48rem one shows at a time, with back controls; from 48rem the list and one surface; from 75rem the list, the conversation, and the terminal surface as a third column when open. Under 48rem the live strip and the composer's textarea have smaller maximum heights and each scrolls by itself, and the conversation keeps about three lines; a window too short for all of them scrolls the conversation surface, so Send stays reachable. The conversation and Events show recorded history only: plain text, blobs as preview, never screen text.

- **List**: a `nav` with one `h2` per displayed group, "Waiting for you", "Working", "Quiet", each row once. A row names the thread `@name`, or `agent · <last segment of cwd>` when unnamed, and gives one line saying why it is in its group:
  - Closed: quiet, labelled closed, after the other quiet rows; its line is its latest report or message, else its state.
  - No valid thread copy: working while the host's turn is `running`, else quiet, never waiting; its line is the host's state, labelled "last known" or "unavailable".
  - Waiting, in this order: an open card (line `tool: tool_input preview`, "Answer" binds the terminal's key bar to that card as the live strip's "Answer" does), turn `awaiting_approval` ("Awaiting an approval in the CLI"), an attention cause (its title), a pending decision (the decision's `D-xxxx: question`, else "Decision pending"; "Answer" opens the conversation). A decision is pending while the task is `blocked`, the turn is not `running`, and no input is active, and in addition either the latest `task_set` is newer than the latest `user_message` or the copy knows neither (§5 "List limits").
  - Working: turn `running` or an active input. Quiet: the rest. Both show the latest task summary or assistant text (200 characters), else the state.
  - A failed stream shows its error with Retry; a transient one shows "retrying". A row that changes group stays observed for the followed set, and a focused row button or "Answer" keeps the focus on that thread's row (its row button when the new row has no "Answer").
- **Conversation**: the header names the thread and, on one truncated line, `agent · <last segment of cwd>`, with the full path as its title. From the window, user and agent messages, task reports with a summary, permission requests, and launch exits, newest at the bottom; consecutive recorded tool entries (hidden kinds between them do not split them) fold into one expandable line counting distinct tool ids, and a fold the owner expanded stays expanded when a page adds entries at either end. The live strip and the composer sit below it. The strip comes from the thread's copy, so it works whatever part of the history is shown: open cards with "Answer" first, then attention notes (`docs/design/w2-composer.md` §2.4), then the inputs. It is not a live region.
- **Scroll**: once per window, after its tail arrives, the conversation shows its end without moving focus; an event arriving while the end is in view keeps it in view, otherwise the position holds and "Jump to latest" shows. "Load older" and "Load newer" keep the item being read (an entry of an expanded fold included) at its offset unless the cap removed it; §5 "Conversation scroll limits" lists the exceptions.
- **Events**, on the terminal surface (Terminal → Events): every event of the window in `seq` order with the window controls.

## 3. Decisions

| # | Decision | Rejected |
|---|---|---|
| D1 | Compile-time embedding; Rust-only builds need no Node; releases require it. | Disk serving (skew); a mandatory web build; `rust-embed`. |
| D2 | A pure reducer, drivable by fast-check. | Hook state; Q-B trace replay (records `core` calls). |
| D3 | IndexedDB with generations (mvp:289); re-pairing reverses it. | `HttpOnly` cookie; `sessionStorage`. |
| D4 | Capped, visible-first following. | Rereading `GET /api/threads`: outside Q-B. |
| D5 | A detachable window over backward reads. | Unbounded copies; a second cursor. |
| D6 | Strict CSP, no Trusted Types policy or `data:` assets; `'wasm-unsafe-eval'` for the terminal view's WebAssembly emulator only (`docs/design/t2-terminal.md` D6). | `'unsafe-eval'`; a report route. |
| D7 | No service worker: Android is Phase 2; a cached shell outlives upgrades. | Installable now. |
| D8 | pnpm workspace, exact pins; job `web` (macOS): typecheck, Vitest, Playwright (Chromium, WebKit) on the production `chaldea`, FakeCli as `claude`. | A fake server (no real Host, Origin, CSP). |

All reversible.

## 4. Acceptance Criteria

**Purpose layer** (owner, real browser).

| ID | Criterion (EARS) |
|---|---|
| W1-1 | When the owner runs `chaldea open` (browser cold and warm), the list shall appear with no fragment left; a spent link in a fresh profile shall ask for a fresh link (PR8-P-4). |
| W1-2 | While a Claude thread runs, its followed row shall update live, and so shall its conversation and Events while they show the attached history window. |
| W1-3 | When the daemon stops, the page shall keep its content, show offline and the last sync time, and catch up after restart without duplicate or missing rows. |
| W1-4 | At 390 × 844 CSS px, the list, the conversation, and Events shall show every field and control without horizontal scrolling, and the conversation shall keep about three lines with the textarea and Send in view without scrolling the page. |

**Plan layer** (each test fails on revert).

| ID | Claim (EARS) | Test |
|---|---|---|
| W1-5 | When the network quiesces after losses, delays, restarts, and epoch changes, the client shall hold the server's epoch, cursors, owned projections, and exact window (applied pages), within §5's oversize limit (CL-13). | Vitest `sync.converges`, `sync.window` |
| W1-6 | Stale responses and failed reads shall change no epoch or copy; the rest of §2.3 shall hold. | `sync.generations`, `paging`, `heads`, `f1`, `vanished`, `reconnect`, `failures`, `status` |
| W1-7 | The window shall follow §2.4, all history reachable within §5's limit. | `sync.window` |
| W1-8 | The decoder shall match Rust's golden cases; bad outer bodies keep the copy. | Vitest `decode.golden`; drift check; Playwright `generic_rows` |
| W1-9 | Builds and `chaldea open` shall follow §2.1. | daemon `pwa_mount`; `open_without_pwa`; release smoke |
| W1-10 | Pairing, requests, and tabs shall follow §2.2. | Playwright `pair_once`, `request_policy`, `new_database_repairs`, `two_tabs`; Vitest `credential.generation` |
| W1-11 | The built app shall raise no CSP violation; an injected sink shall be blocked. | Playwright `csp_clean`, `csp_enforced` |
| W1-12 | After a restart, an event absent before the stop shall appear, offline shown meanwhile. | Playwright `offline_then_catch_up` |

## 5. Risks and Limits

- **Screen as state** (invariant 1): no action carries screen data; W1 never uses `/screen` or attach.
- **Limit, one OS account**: same-origin script could read the token; the MVP trusts the account.
- **Epochs**: a restored database keeping tokens and epoch shows only through `CursorAhead`.
- **Limits**: history within the read limit is reachable through "Load older" in the conversation and, event by event, through Terminal → Events; evicted storage costs one `chaldea open`; a snapshot can pass 16 MiB (e.g. 250 unresolved 64 KiB inputs, `payload.rs:18`, or a huge thread list); a back/forward return reloads the page (with the daemon down, the last view is lost).

- **Conversation scroll limits** (accepted, not handled):
  - When the window is at its cap and an event arrives while the owner reads away from the end, the rendered content removed from the front shifts the position by its height (none, one or several items), and a trim of a window that started at the first event also shows "Load older" above the history, which shifts the item down.
  - "Load older" keeps the reading position when the browser can scroll to the offset that keeps the item being read where it was. The scroll is clamped, and the item moves, when the content below the item is shorter than the area below it, or when the needed offset is before the start.
  - A conversation whose tail arrives while its surface is hidden scrolls to the end when the surface is next rendered while visible; a reveal by CSS alone (a window resize across a breakpoint) does not trigger it.
  - When the conversation's area shrinks (the composer or the live strip grows), the end can leave the view; scrolling or "Jump to latest" returns to it.
  - The end counts as in view until the end marker's observer reports that it left, so an event that arrives before that notification can still pull the view back to the end.
  - A decision card (`docs/design/w2-composer.md` §2.1 "Decision fill") turns back into a plain line once its decision is no longer the row's pending decision: an answer from any client, a send from this tab (its input becomes active before the prompt is recorded), or a permission card or attention outranking it. When that card is above the view while the owner reads away from the end, the items below can move up by up to the card's extra height (the scroll can be clamped).
  - An expanded tool fold closes when a capped update removes both ends of the range it had when it was opened, even if entries in between remain. After the daemon's database is replaced (a new epoch), a fold that contains either end of a remembered range shows as open.
- **Answer on an ended attempt**: `docs/design/t2-terminal.md` §2.2 "Ended".
- **List limits** (accepted):
  - A row's line and its pending decision come from the thread copy's own events, and a snapshot gives only its last 50 events. With the task `blocked`, the turn not `running`, and no active input, a decision is pending when the latest report is newer than the latest known prompt, or when neither a report nor a prompt is among those events. So evicting only the prompt before a kept report changes nothing. When a prompt is among them but the earlier report is not, the row does not wait (the prompt is the newer). When neither is known, the line is "Decision pending" without the question. A thread that stays `blocked` after its answer and then records 50 more events stays as it was while its copy is followed, and shows as waiting again once a later snapshot replaces the copy.
  - An input acknowledged by hand without a recorded prompt leaves its decision pending.
  - Acting on another thread's attention note opens that thread first; only a permission row answers from the list.
  - A pointer press that lands on a row while it moves to another group can reach the row now under the pointer, or none.

## 6. Canonical Text

mvp §2.4 "Offline" (statuses), §2.5 route table (`/` headers), §3 (validators; "Tooling": the `web` job and the release command, D8); daemon-lifecycle §2.13 `chaldea open` step 2 (the page check); formal-specs §7.4 "PR 18" (an empty database reaches browsers as 401).
