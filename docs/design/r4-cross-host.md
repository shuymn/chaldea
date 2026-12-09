# R4: Cross-Host Addressing

R4 makes arch §1 scenario 3 hold: from the Mac, the owner continues and answers a role on another host (the Windows verifier), whose own `chaldea` and store resolve the thread and check the grant. Phase 2 is excluded.

Status: proposed; Q1 (D1–D2) and Q2 (D3) await the owner.

## 1. Facts (2026-12-09, the tested SSH configuration)

- Daemons bind `127.0.0.1` and accept only a loopback `Host`.
- SSH key login works; no Chaldea firewall rule or overlay network exists.
- The Windows SSH shell, PowerShell 5.1, drops embedded `"` from native argv; stdin and stdout passed byte for byte; an SSH command took about 0.7 s.

## 2. Decisions

**D1. Transport: framed exec over SSH** (Q1). Each invocation is one SSH session running a fixed command, `chaldea remote`, with request and reply as frames on stdin and stdout (D3). The owner token never leaves Windows, and the remote CLI reaches its daemon on loopback as a local CLI does, so `Host`, Bearer, receipts, and store binding stay as today. Rejected: an **SSH tunnel** with the Mac CLI as client (a Windows owner token copy on the Mac, sent to whatever holds the local port; tunnel ownership and lifecycle; store binding across connections needs a new receiver-side check); a **LAN listener** (network-facing service, TLS, firewall, a `Host` change in the irreversible auth boundary); an **overlay** (none installed; connectivity only).

**D2. Accepted authority** (Q1). Any Mac process that can use the owner's SSH key has the Windows account's authority, whatever Chaldea checks. The CLI refuses `--ssh` and `recover` in a launch context (any of `CHALDEA_AGENT_TOKEN`, `CHALDEA_URL`, `CHALDEA_THREAD_ID` set, even empty); this guards against accidents only. An enforced boundary needs a credential agents cannot use, at authentication and for the open session; neither transport has one.

**D3. Interface** (Q2, public CLI):

- **`chaldea remote`** (on the owning host, the SSH command). It reads its daemon's `epoch` (mvp §2.4) and writes a **ready frame** `{v: 1, epoch}` before reading stdin (no serving daemon: a `posted: false` reply). It reads one request frame `{v: 1, epoch, command_id, verb, args}` (the verb's CLI arguments, text included), validates it in full, and makes zero POSTs when it is cut, oversized, invalid, or carries another `epoch`. It runs the verb as the local CLI does, in that process, and writes one reply frame `{v: 1, posted, final, exit, stdout, stderr}`: `posted` if a mutating POST may have been written, `final` if the reply resolves the operation. Frames are a decimal length, a newline, then that many JSON bytes (≤ 8 MiB).
- **`chaldea --ssh <destination> --epoch <epoch> <verb> …`** (on the Mac) for `inspect`, `spawn`, `send`, and `wait`. It runs `ssh -T -a -x -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -o LogLevel=ERROR -- <destination> chaldea remote`, writes nothing until a valid ready frame with that `epoch` arrives, and prints only a validated reply. `chaldea --ssh <destination> ready` prints the `epoch` to enroll.
- **`chaldea recover <record>`** resends a recovery record (D5).
- **Skill:** `${XDG_CONFIG_HOME:-$HOME/.config}/chaldea-role/hosts` holds `<name> <destination> <epoch>` lines; a malformed or duplicate line, an unreadable file, or a destination starting with `-` fails every mapped command; no line means local, as R2. `role-run <name> <verb> …` runs through the route, else locally; `role-run recover <record>` runs `chaldea recover`. Rejected: a daemon registry (host-first routing in the core).

**D4. Outcomes**, for every routed verb, by what the caller saw:

| Caller saw | Exit | Record |
|---|---|---|
| No valid ready frame (connection, host key, missing `chaldea`, stray output), another `epoch`, or an unsaved record | 1, naming the destination; nothing sent | none |
| A reply with `posted: false`, or a read verb without a final reply | 1, or the reply's exit | deleted |
| A complete reply with `final: true` | the reply's exit | deleted |
| Anything else after release (cut or invalid reply, `final: false`) | 4, printing `role-run recover <record>` | kept |

No unattended replay: within one invocation the remote CLI retries its daemon with the same `command_id` to its cutoff, as today; across invocations only the owner's `recover` resends, never elsewhere.

**D5. Recovery record.** Before releasing a `spawn` or `send`, the CLI atomically writes `<state dir>/recovery/<command_id>.json` (0600): the destination, its host-key identity (`ssh -G` user, hostname, port, host-key alias), `epoch`, verb, `command_id`, and the exact request frame. The frame holds `send`'s concrete thread id (from a routed `inspect`) and `spawn`'s absolute remote `cwd`. The prompt text stays in this file until resolved. `recover` applies the launch-context guard, sends nothing on a host-key identity or `epoch` mismatch, else the byte-identical frame. Receipts (mvp §2.4): completed replays; running is retried to the cutoff; unfinished at a restart is `unknown_after_crash`, final; none executes once on that store; another token or body is `conflict`.

**D6. Scope.** Routed verbs are `inspect`, `spawn`, `send`, `wait`, and `recover`; others stay local-only. `role-continue` routes its `inspect` and `spawn`, keeps R2's branches, and prints the routed `wait`. For a mapped role's live or unconfirmed thread it prints R2's hint prefixed `on <destination>:`, to run on that host: smaller than routing `stop`.

## 3. Acceptance criteria

One CLI-only run: current builds, `verifier` enrolled, Claude Code and a checkout with `roles/verifier/brief.md` on Windows. "On Windows" checks run `chaldea` there, not through the route.

| ID | Criterion (EARS) | Source | Check |
|---|---|---|---|
| R4-1 | When the owner runs `role-continue verifier --agent claude --cwd <checkout> --prompt <instruction>`, a thread `verifier` shall start on Windows in that checkout, and none on the Mac. | arch §1 sc. 3 | On Windows: thread, `cwd`; Mac threads unchanged. |
| R4-2 | When the owner runs the printed `wait`, the Mac shall print the report made after that input. | arch §1 sc. 3 | On Windows: that `task_set`. |
| R4-3 | When the owner answers with `role-run verifier send @verifier <text>` holding Japanese, `"`, `'`, and a newline, that `input_id`'s `user_message` shall equal the adapter's expected form. | invariant 4 | On Windows: the payload. |
| R4-4 | When, after that thread is stopped on Windows, the owner runs `role-continue verifier` alone, a new thread shall start there with the same agent and path and the first prompt `verifier, continue`. | arch §1 sc. 1, 3 | On Windows: the new launch's `user_message`. |
| R4-5 | If the Windows host is asleep, or its daemon stopped, `role-continue verifier` shall exit 1 naming the destination, with no launch on either host. | roadmap R4 | Both hosts: launch events before and after. |
| R4-6 | If the reply is lost after Windows accepted `spawn` (separately, `send`), the command shall exit 4 printing `role-run recover <record>`, and `recover` shall return the original thread (input) id with exactly one effect. | roadmap R4 | Caller `hold_reply` fault hook: see acceptance on Windows, interrupt, recover, count launches (inputs) on Windows. |

## 4. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| R4-C1 | `chaldea remote` writes the ready frame before reading stdin and makes zero POSTs for a cut (at a UTF-8 boundary), oversized, invalid, or other-`epoch` request. | D3 | `remote_frame_validation` |
| R4-C2 | The caller writes no request byte before a valid ready frame with the expected `epoch` and prints nothing from a partial or invalid reply. | D3, D4 | `ssh_caller_gates_and_validates` (fake `ssh`) |
| R4-C3 | Each D4 row yields its exit and record state. | D4 | `ssh_outcome_table` |
| R4-C4 | The record exists (0600) before release; `recover` sends the byte-identical frame, or nothing on a binding mismatch or in a launch context. | D2, D5 | `recover_binds_route` |
| R4-C5 | `--ssh` passes exactly D3's options and command, and in a launch context (each variable alone, empty included) starts no `ssh`. | D2, D3 | `ssh_invocation` |
| R4-C6 | `role-run` fails closed on route errors, never running a mapped role locally; unmapped `role-continue` keeps R2's behaviour; mapped hints carry `on <destination>:`. | D3, D6 | `role_run_script`; `role_continue_script` |
| R4-C7 | Frames pass intact via PowerShell 5.1. | D1 | R4-3 on the real host |
| R4-C8 | `Host` and Bearer checks unchanged. | D1 | `http_layers::host_rejections`, `bearer_rejections` |

## 5. Risks and limits

- **Store identity** is `epoch`, read and used in one remote process as by the local CLI today: a daemon replaced within one invocation, or a database restored from a copy, goes undetected; recovery assumes an intact store history.
- **Windows setup:** the daemon starts at the desktop (SSH-started survival unchecked); a matching `chaldea` is on the SSH `PATH`.
- **Cross-host agent delegation** waits for D2's enforced boundary.

## 6. Slices

Each updates `architecture.md` §1, `mvp-design.md` §2.4–§2.5, `r2-role-tag.md` D6, the role skill, or `README.md` as it touches them.

1. **CLI** (D2–D5): R4-C1–C5 and C8 pass on macOS and Windows CI.
2. **Skill** (D3, D6): R4-C6, then §3 and R4-C7 on the real hosts.
