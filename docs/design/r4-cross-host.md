# R4: Cross-Host Addressing

R4 makes arch §1 scenario 3 hold: from the Mac, the owner continues and answers a role on another host (the Windows verifier). The **owning host**'s store resolves the thread and checks the grant; the reply returns to the owner's terminal. Phase 2 is out of scope.

Status: proposed; Q1 (transport, trust) and Q2 (CLI) await the owner.

## 1. Facts (2026-12-09, Mac to the Windows host)

- Daemons bind `127.0.0.1`; `Host` must name loopback and the daemon's own port. The owner CLI reads port and token from its local state directory and derives `Host` from the port it dials.
- SSH key login and forwarding to the remote loopback work. No Chaldea firewall rule or overlay network exists.
- The Windows SSH shell, PowerShell 5.1, drops embedded `"` from native argv and loses exit codes without `; exit $LASTEXITCODE`; stdin and stdout pass byte for byte. An SSH command takes 0.7 s.

## 2. Outcomes

A routed command ends in one of three outcomes, by what the caller saw:

1. **Failed before dispatch** (exit 1, naming the SSH destination): the caller wrote no byte of the command. The **ready signal** is a complete, valid read of the owning store's `epoch` (mvp §2.4) by the same invocation; it suffices because the command is released only after it. Zero launches anywhere; nothing runs elsewhere.
2. **Result** (its exit code): a complete reply, validated before printing, success or refusal.
3. **Unknown** (exit 4): the command may have been written; no complete reply arrived. The caller saves a recovery file and prints `role-run recover <file>`, never resending by itself. For `inspect` and `wait` this is a failed read (exit 1).

**Recovery** is bound to the original store and request. The recovery file (0600, caller's state directory) keeps the route, `epoch`, `command_id`, and exact request body, never a shell command line. The body holds `send`'s concrete thread id (resolved first, R2 D4) and `spawn`'s absolute remote `cwd`. `recover` reopens the recorded route, checks the store's `epoch`, and sends nothing on a mismatch or an incomplete file, else the byte-identical body. Receipts (mvp §2.4): completed → replays; running → `in_progress`, retried to the cutoff; unfinished at a restart → 409 `unknown_after_crash`, final; none → executes once there; another token or body → 409 `conflict`.

## 3. Decisions

**D1. Transport** (Q1). Both keep `Host`, Bearer, and the owning store unchanged:

- **(a) SSH tunnel, recommended.** One `ssh -f -N -o ExitOnForwardFailure=yes -L 127.0.0.1:<local>:127.0.0.1:<remote>` per destination, shared through a control socket with `ControlPersist`. The CLI's **remote mode** dials `<local>`, sends `Host: 127.0.0.1:<remote>` and the Bearer token from a file, skips state-dir discovery, and sends `cwd` verbatim. HTTP frames both directions (the daemon acts only on a whole body); a lost reply is retried with the same `command_id` to the cutoff, so most losses replay unattended.
- **(d) SSH exec of the remote CLI.** A fixed command, `chaldea remote`, no user data in argv. The remote writes a ready frame (version, `epoch`), then reads one bounded, length-prefixed request and validates it in full; a cut makes zero daemon calls. The reply is one length-prefixed frame (exit code, stdout, stderr, `unknown`). Outcomes come from frames, never shell exit status, so a missing `chaldea` is a missing ready frame (outcome 1).

| | (a) tunnel | (d) remote exec |
|---|---|---|
| New mechanism | Remote mode; tunnel reuse | A stdio protocol at both ends |
| Windows needs | daemon on a fixed `--port` | a matching `chaldea` on the SSH `PATH` |
| Mac holds | SSH key, Windows owner token copy | SSH key |
| Lost reply | Replays automatically | Always unknown |

(a) needs less new mechanism: HTTP, receipts, and `epoch` are already the forwardable contract (mvp §2.4), and no remote shell parses anything. Choose (d) if no Windows daemon credential may rest on the Mac. Rejected: (b) a LAN listener (network-facing service, TLS, firewall, a `Host` change in the irreversible auth boundary); (c) an overlay (none installed; only connectivity).

**D2. Trust model** (Q1). Any process running as the owner on the Mac that can use the owner's SSH key (or, under (a), read the token copy) has the Windows account's authority, whatever `role-run` checks. `role-run` refusing a mapped role in a launch context (any `CHALDEA_AGENT_TOKEN`, `CHALDEA_URL`, `CHALDEA_THREAD_ID`, even empty) guards only against accidents. SSH runs with `-T -a -x`, `BatchMode=yes`, `StrictHostKeyChecking=yes`, `ConnectTimeout=10`, `ServerAliveInterval=10`, `ServerAliveCountMax=3`, `LogLevel=ERROR`, and `--` before the destination. Keeping agents out needs a credential they cannot use (a touch-confirmed key restricted to the forward), enforced by the key.

**D3. Role → route is a skill convention.** `${XDG_CONFIG_HOME:-$HOME/.config}/chaldea-role/hosts` has lines `<name> <destination> <local port> <remote port>` and `#` comments; the token copy is `tokens/<destination>` beside it (0600). A malformed or duplicate line, an unreadable file, or a destination starting with `-` fails every mapped command. No line means local, exactly R2. Rejected: a daemon registry (host-first routing in the core); `roles/<name>/host` (the caller would have to stand in the checkout).

**D4. Scope: `inspect`, `spawn`, `send`, `wait`.** `role-run <name> <verb> …` routes these for a mapped role and refuses others. `role-continue` uses `role-run` for `inspect` and `spawn`, keeps R2's branches, and prints follow-ups as `role-run` commands.

## 4. Acceptance criteria

One CLI-only run: current builds, `verifier` mapped, Claude Code and a checkout with `roles/verifier/brief.md` on Windows. "No Mac thread": Mac `chaldea inspect @verifier` prints `chaldea: no thread named verifier`.

| ID | Criterion (EARS) | Source | Check |
|---|---|---|---|
| R4-1 | When the owner runs `role-continue verifier --agent claude --cwd <checkout> --prompt <instruction>`, a thread `verifier` shall start on Windows in that checkout, with no Mac thread. | arch §1 sc. 3 | `role-run verifier inspect @verifier --json`; Mac `inspect`. |
| R4-2 | When the owner runs the printed wait, the Mac shall show the role's `task_summary`. | arch §1 sc. 3 | Its output. |
| R4-3 | When the owner answers with `role-run verifier send @verifier <text>` holding Japanese, `"`, `'`, and a newline, that input's Windows `user_message` shall equal the adapter's expected form. | invariant 4 | Event payload in `inspect --json`. |
| R4-4 | When, after that thread is stopped on Windows, the owner runs `role-continue verifier` alone, a new thread shall start there with the same agent and path and the prompt `verifier, continue`. | arch §1 sc. 1, 3 | `inspect --json`: new id, `agent`, `cwd`. |
| R4-5 | If the Windows host is asleep, or its daemon stopped, `role-continue verifier` shall exit 1 naming the destination, and no host shall gain a thread. | roadmap R4 | Exit, stderr; Windows `@verifier` id unchanged; no Mac thread. |
| R4-6 | If the connection is cut after Windows accepted `spawn` (or `send`), the command shall exit 4 printing `role-run recover <file>`, which shall return the thread (input) id seen on Windows before the cut. | roadmap R4 | See the id on Windows, then kill the tunnel; else inconclusive. |

## 5. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| R4-C1 | Remote mode dials the given port with the configured `Host` and the file's token, reads no state directory, and sends `cwd` verbatim. | D1 | `remote_mode_request_head` |
| R4-C2 | A command is written only after a valid ready read in the same invocation; a tunnel or read failure makes zero command POSTs and exits 1. | §2 | `remote_ready_gates_writes` |
| R4-C3 | A cut reply is retried with the same `command_id`; at the cutoff the CLI writes the recovery file and exits 4; a partial reply is never printed. | §2 | `remote_unknown_writes_recovery` |
| R4-C4 | `recover` sends nothing on an `epoch` mismatch or incomplete file, else a byte-identical body. | §2 | `recover_binds_store`; `http_commands` restart test |
| R4-C5 | `role-run` routes only D4's verbs, fails closed on route errors and in a launch context (each variable alone, empty included) without starting `ssh`, never runs a mapped role locally, and passes D2's options. | D2–D4 | `role_run_script` (fake `ssh`, `chaldea`) |
| R4-C6 | Unmapped, `role-continue` runs exactly R2's commands; mapped, it routes and prints `role-run` follow-ups. | D4 | `role_continue_script` |
| R4-C7 | The daemon's `Host` and Bearer checks are unchanged. | D1 | `http_layers` Host tests |

Under (d), C1–C3 become `remote_frame_validation` (a cut at a UTF-8 boundary makes zero POSTs) and `remote_no_ready_frame`.

## 6. Risks and limits

- **Windows setup:** the owner starts the daemon at the desktop (SSH-started survival unchecked) on a fixed `--port` and copies its owner token once; a revocable paired token comes later.
- **Cross-host agent delegation** waits for D2's stricter credential.

## 7. Slices

Each updates its canonical docs (`architecture.md` §1, `mvp-design.md` §2.4–§2.5, `r2-role-tag.md` D6, the role skill, `README.md`).

1. **CLI remote mode and `recover`** (§2, D1): R4-C1–C4 and C7 pass on macOS and Windows CI.
2. **`role-run` and `role-continue` routing** (D2–D4): R4-C5, C6, and §4 on the real hosts pass.
