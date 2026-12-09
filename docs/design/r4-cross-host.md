# R4: Cross-Host Addressing

R4 makes arch §1 scenario 3 hold: from the Mac, the owner continues and answers a role on another host (the Windows verifier), whose own `chaldea` and store resolve the thread and check the grant.

Status: proposed; Q1 (D1–D2) and Q2 (D3–D5) are open.

## 1. Facts (2026-12-09, the tested SSH configuration)

SSH key login works; no Chaldea firewall rule or overlay exists. The Windows SSH shell, PowerShell 5.1, drops `"` from native argv but passed stdin and stdout byte for byte; a command took 0.7 s.

## 2. Decisions

**D1. Transport: framed exec over SSH** (Q1). Each invocation is one SSH session running `chaldea remote`, framed on stdio (D3); the remote CLI reaches its daemon on loopback as today. Under the same store limit (§6), it keeps the owner token on Windows with no local forward; an **SSH tunnel** would reuse HTTP framing but needs a token copy on the Mac and a tunnel lifecycle, winning only if Windows cannot run a matching `chaldea` over SSH. Rejected: a **LAN listener** (TLS, firewall, a `Host` change); an **overlay** (none installed).

**D2. Accepted authority** (Q1). Any Mac process that can use the owner's SSH key has the Windows account's authority, whatever Chaldea checks. Refusing `--ssh` and `recover` in a launch context (any launch variable set, even empty) only prevents accidents. Enforced isolation needs a credential agents cannot use; neither transport has one.

**D3. Interface** (Q2, public CLI):

- **`chaldea remote`** (on the owning host). Its first frame, flushed before it reads stdin, is a **ready frame** `{v: 1, epoch}` (mvp §2.4), or, with no serving daemon, a `posted: false` reply. It reads one request `{v: 1, epoch, command_id, verb, args}` and makes zero POSTs if it is cut, oversized, invalid, or of another `epoch`. It runs the verb with the frame's `command_id` on every attempt and replies `{v: 1, posted, final, exit, stdout, stderr}`. `posted` comes from the HTTP write path: once any attempt may have written a POST, later failures, 408s, or refusals never clear it. `final` means a stored result or a terminal receipt. Stdout carries only frames: a decimal length, newline, and that many JSON bytes (≤ 8 MiB).
- **`chaldea --ssh <destination> --epoch <epoch> <verb> …`** (on the Mac) for `inspect`, `spawn`, `send`, `wait`. It runs `ssh -T -a -x -S none -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -o LogLevel=ERROR -- <destination> chaldea remote` and writes nothing before a ready frame with that `epoch`. `spawn` needs an explicit `--cwd`, sent verbatim (the remote refuses a relative one); `send @<name>` resolves the name in a separate routed read, so the frame holds the thread id. `--ssh <destination> ready` prints the `epoch`.
- **`chaldea recover <record>`** (D5).
- **Skill:** `${XDG_CONFIG_HOME:-$HOME/.config}/chaldea-role/hosts` holds `<name> <destination> <epoch>` lines; a malformed or duplicate line, an unreadable file, or a destination starting with `-` fails mapped commands; unmapped is R2. `role-run <name> <verb> …` runs through the route; `role-run recover` runs `chaldea recover`. Rejected: a daemon registry (host-first core routing).

**D4. Outcomes** of a first invocation:

| Caller saw | Exit | Record |
|---|---|---|
| No ready frame (connection, host key, missing `chaldea`, stray output), another `epoch`, an early `posted: false` reply (its stderr shown), or an unsaved record | 1, naming the destination | none |
| A `posted: false` reply, or a read without a final reply | 1, or the reply's exit | deleted |
| A validated `final: true` reply | its native exit | deleted |
| Anything else after release (a cut or invalid reply; `posted` without `final`), whatever the SSH exit | 4, printing `role-run recover <record>` | kept |

No unattended replay: the remote CLI retries its daemon with the same `command_id` to its cutoff, as today; then only the owner's `recover` resends, never elsewhere.

**D5. Recovery record.** Before releasing a `spawn` or `send`, the CLI atomically writes `<state dir>/recovery/<command_id>.json` (0600): the destination, its saved SSH configuration (`ssh -G` user, hostname, port, host-key alias), `epoch`, and the exact request frame, prompt text included. `recover`, under the launch-context guard, sends the byte-identical frame only while that configuration, strict host-key verification, and the enrolled `epoch` hold. It keeps the record unless the original write is settled: deleted only on its stored result, or on `unknown_after_crash`, reported as an unknown effect with replay stopped. Receipts (mvp §2.4): completed replays; running is retried; none executes once there; another body or token conflicts only when a receipt exists, settling nothing.

**D6. Scope.** Only D3's verbs are routed. `role-continue` routes `inspect` and `spawn`, keeps R2's branches, and prints the routed `wait`; for a mapped role's live or unconfirmed thread it prefixes R2's hint with `on <destination>:` (smaller than routing `stop`).

## 3. Acceptance criteria

One CLI-only run: current builds, `verifier` enrolled, Claude Code and a role checkout on Windows. Windows checks run `chaldea` there, not through the route.

| ID | Criterion (EARS) | Source | Check |
|---|---|---|---|
| R4-1 | When the owner runs `role-continue verifier --agent claude --cwd <checkout> --prompt <p>`, a thread `verifier` shall start on Windows there, none on the Mac. | arch §1 sc. 3 | Windows thread, `cwd`; Mac threads. |
| R4-2 | When the owner runs the printed `wait`, the Mac shall print the report made after that input. | arch §1 sc. 3 | Windows `task_set`. |
| R4-3 | When the owner answers with `role-run verifier send @verifier <text>` holding Japanese, `"`, `'`, and a newline, that input's `user_message` shall equal the adapter's expected form. | invariant 4 | Windows payload. |
| R4-4 | When, after that thread stops, the owner runs `role-continue verifier` alone, a new Windows thread shall start with the same agent and path and the prompt `verifier, continue`. | arch §1 sc. 1, 3 | Windows: new id, `agent`, `cwd`, first `user_message`. |
| R4-5 | If the Windows host sleeps or its daemon is stopped, `role-continue verifier` shall exit 1 naming the destination, with no launch anywhere. | roadmap R4 | Exit, stderr; launch events on both hosts. |
| R4-6 | If the reply is lost after Windows accepted `spawn` (separately, `send`), the command shall exit 4 printing `role-run recover <record>`, which shall return the original thread (input) id with one effect. | roadmap R4 | `hold_reply` fault hook; Windows launch (input) count. |

## 4. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| R4-C1 | `chaldea remote` flushes the ready frame before reading stdin and makes zero POSTs for a cut (at a UTF-8 boundary), oversized, invalid, or other-`epoch` request. | D3 | `remote_frame_validation` |
| R4-C2 | A fixture daemon accepts the first POST, loses its reply, then refuses the retry: the reply is `posted` without `final`; the Mac exits 4, keeping the record. | D3, D4 | `remote_posted_survives_retry` |
| R4-C3 | The caller writes nothing before a valid ready frame, prints nothing from a partial reply, and gives each D4 row its exit and record state. | D3, D4 | `ssh_outcome_table` (fake `ssh`) |
| R4-C4 | The record exists (0600) before release; `recover` sends the identical frame, or nothing on a mismatch or in a launch context, keeping the record per D5. | D2, D5 | `recover_binds_route`; `recover_keeps_unresolved` |
| R4-C5 | `--ssh` passes exactly D3's options and command, and starts no `ssh` in a launch context (each variable alone or empty). | D2, D3 | `ssh_invocation` |
| R4-C6 | `role-run` fails closed on route errors, never running a mapped role locally; unmapped `role-continue` is R2's; mapped hints carry `on <destination>:`. | D3, D6 | `role_run_script`; `role_continue_script` |
| R4-C7 | Frames pass intact via PowerShell 5.1. | D1 | R4-3 on the real host |
| R4-C8 | `Host`, Bearer unchanged. | D1 | `http_layers::host_rejections`, `bearer_rejections` |

## 5. Checks for the implementation review

- R4-2: with an older report present, the wait prints the report after that input.
- R4-6: cut before the caller validates; `recover` while Windows is down keeps the record; the next returns the original id with the same daemon verb, `command_id`, and arguments, one effect, and no record.
- C1, C5, C7: the ready frame arrives while stdin is open and empty; `-S none` is passed; an early `posted: false` reply and a UTF-8 request cross PowerShell 5.1.

## 6. Risks and limits

- **Store identity** is `epoch`, as locally today: a daemon replaced within one invocation, or a restored database copy, goes undetected; recovery assumes intact store history.
- **Windows setup:** the daemon starts at the desktop (SSH-started survival unchecked); a matching `chaldea` is on the SSH `PATH`.
- **Cross-host agent delegation** waits for enforced isolation (D2).

## 7. Slices

Each updates the docs it touches (arch §1, mvp §2.4–§2.5, R2 D6, the role skill, `README.md`).

1. **CLI** (D2–D5): R4-C1–C5 and C8 pass on macOS and Windows CI.
2. **Skill** (D3, D6): R4-C6, then §3 and C7 on the real hosts.
