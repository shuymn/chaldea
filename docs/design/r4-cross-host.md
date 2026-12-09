# R4: Cross-Host Addressing

R4 makes arch §1 scenario 3 hold: from the Mac, the owner addresses a role on another of the owner's hosts (the Windows verifier). The command runs on the owning host, which resolves `@<name>` and checks the grant against its own store; the reply returns to the owner's terminal. Phase 2 is out of scope.

Status: proposed. D1, D3, and D4 change a security boundary or a public contract and await the owner's decision; D2 is a skill convention.

## 1. Facts

Observed from the Mac to the Windows host over the LAN (2026-12-09):

- Daemons bind `127.0.0.1` only (`lifecycle/startup.rs` `bind`); `Host` must be `127.0.0.1:<port>` or `localhost:<port>` with the daemon's own port (`http/guard.rs` `is_own_authority`). The owner CLI finds port and token through its local state directory (lock, `daemon.json`, live pid), so it cannot reach another host's daemon.
- The Mac reaches the Windows host by SSH key; its sshd allows TCP forwarding (a forward to the remote loopback answered). No inbound firewall rule exists for Chaldea; no overlay network (Tailscale, ZeroTier, WireGuard) is installed on either host.
- The Windows SSH default shell is Windows PowerShell 5.1. It passes UTF-8 argv (Japanese, astral, combining marks, newlines) to a native program intact but **drops embedded `"`**, and returns 1 for any failing native program unless the command ends `; exit $LASTEXITCODE`. Stdin reaches a native program byte for byte.
- One SSH command costs about 0.7 s.

## 2. Decisions

**D1. Transport: run the owning host's own `chaldea` over SSH** (security boundary; owner decides). The caller runs `ssh <destination> chaldea <verb> …`; the remote CLI uses its own state directory, owner token, and `@<name>` resolution, and reaches its daemon on loopback, so no listener, token, or `Host` rule changes. The trust added is SSH's: whoever logs in as the owner there acts as its owner.

| Option | Gains | Gives up | Reversible | Cost |
|---|---|---|---|---|
| **(d) SSH exec of the remote CLI** (chosen) | No new listener; the owner token never leaves its host; `Host` and Bearer unchanged; the owning host resolves names | sshd and `chaldea` on `PATH` on each target; remote-shell quirks (§1); ~0.7 s per command | Fully (a script and two flags) | Low |
| (a) SSH `-L` forward, Mac CLI as client | Mac CLI does everything; loopback on both ends | The remote owner token is copied to the Mac; a new "remote endpoint" CLI mode bypassing discovery; the forward's local port must equal the remote port (the CLI derives `Host` from it) and avoid the Mac daemon's range; tunnel lifecycle | Yes | Medium |
| (b) LAN listener with a per-host token | No SSH dependency | `Host` accepts LAN names (weaker DNS-rebinding defence); Bearer in plaintext on the LAN unless TLS is added; a Windows firewall rule; every LAN device reaches the API; changes arch §2's irreversible auth boundary | Hard | High |
| (c) Overlay network | Stable names across networks | None installed; it still needs (a), (b), or (d) on top | — | — |

**D2. Role → host is a skill convention.** `${XDG_CONFIG_HOME:-$HOME/.config}/chaldea-role/hosts` on the caller holds lines `<name> <ssh-destination>` (an SSH config alias, so addresses stay in the SSH config). No line means local, as in R2. A mapped role is never run locally when its host fails. Rejected: a daemon registry (host-first routing in the core, one daemon vouching for another); `roles/<name>/host` (the caller would have to stand in the checkout, which R2 removed).

**D3. Cross-host dispatch is owner-only** (security boundary; owner decides). `role-run` refuses a mapped role in a launch context (any of `CHALDEA_AGENT_TOKEN`, `CHALDEA_URL`, `CHALDEA_THREAD_ID` set), exit 1, before any SSH; otherwise a Mac agent becomes owner on the remote host. A guard, not a wall: agent processes hold the owner's SSH key today. No grant crosses hosts; each host checks only its own tokens.

**D4. Two CLI flags** (public contract; owner decides), on `spawn` and `send`:
- `--stdin`: the prompt (`spawn`) or text (`send`) is read from stdin as UTF-8, exclusive with the argv form, so prompts never cross PowerShell argv (invariant 4).
- `--command-id <uuid>`: sent instead of a fresh id; the same id and arguments on the same host replay the stored result (mvp §2.4), others get 409 `conflict`.

Rejected: base64 arguments (no shell-neutral decoder on the remote).

**D5. `skills/chaldea-role/role-run <name> <verb> <args…>`** (POSIX `sh`, on the caller) runs `chaldea <verb> <args…>` on the role's host: locally when unmapped, else over SSH with `BatchMode=yes`. It:
- moves `spawn --prompt <text>` and `send <ref> <text>` to `--stdin`;
- adds `--command-id` (from `uuidgen`) to `spawn` and `send` unless given;
- single-quotes every remaining argument and sends `chaldea '<a>' …; exit $LASTEXITCODE`, which POSIX `sh` and PowerShell read the same way; an argument with `'`, `"`, or a control character is refused locally, exit 2;
- passes the remote exit code through; SSH's 255 or a signal on `spawn`/`send` exits 4 printing `outcome unknown: role-run <name> <verb> --command-id <id> …` (rerun on that host only); on other verbs, 255 exits 1 naming the host unreachable.

`role-continue` calls `role-run` for `inspect` and `spawn`; its `inspect @<name> --json` is the reachability check, failing before any command is sent. It prints the follow-up as `role-run <name> wait …`.

## 3. Acceptance criteria

One run on the real Mac and Windows host, CLI only: both daemons serving a current `main` build, `chaldea` on the Windows `PATH`, `verifier` mapped to the Windows host, real Claude Code there, and a Windows checkout with `roles/verifier/brief.md`. "No Mac thread" means Mac `chaldea inspect @verifier` prints `no thread named verifier`.

| ID | Criterion (EARS) | Source | Check |
|---|---|---|---|
| R4-1 | When the owner runs `role-continue verifier --agent claude --cwd <windows checkout> --prompt <instruction>` on the Mac, a thread named `verifier` shall start on the Windows host in that checkout, with no Mac thread. | arch §1 scenario 3 | `role-run verifier inspect @verifier --json`; Mac `inspect`. |
| R4-2 | When the owner runs the printed `role-run verifier wait … --until task --input <i>`, the Mac terminal shall show the role's `task_summary`. | arch §1 scenario 3 | The wait's output. |
| R4-3 | When the owner sends `D-…: <option>` containing Japanese and `"` with `role-run verifier send @verifier …`, the thread's recorded `user_message` shall equal the text. | invariant 4 | `role-run verifier inspect` of the input. |
| R4-4 | If the Windows host is unreachable (asleep or off the network), `role-continue verifier` shall exit non-zero naming the host, with no Mac thread, and the host's `@verifier` shall be unchanged after it returns. | arch §1 scenario 3 | Exit code, stderr; `inspect` on both. |
| R4-5 | If the SSH connection is killed after `spawn` was dispatched, `role-continue` shall exit 4 printing the `command_id` and the rerun; the rerun shall return the `thread_id` that `@verifier` resolves to on the Windows host, with no Mac thread. | roadmap R4 | Kill the Mac's `ssh` during the spawn; rerun; `inspect` on both. |
| R4-6 | While `CHALDEA_AGENT_TOKEN` is set, `role-run verifier inspect @verifier` shall exit 1 without starting `ssh`. | D3 | Exit code; the message names the launch context. |

## 4. Plan layer

| ID | Claim | Source | Test that fails if it breaks |
|---|---|---|---|
| R4-C1 | A `--stdin` prompt or text produces the same request body as the argv form, byte for byte. | D4 | `stdin_text_matches_argv` |
| R4-C2 | `--command-id` sends that id on every attempt; a rerun with it replays the stored result. | D4; mvp §2.4 | `pinned_command_id_replays` |
| R4-C3 | Unmapped, `role-run` runs local `chaldea` with the exact argv; mapped, SSH to the destination with arguments quoted, text on stdin, an id on `spawn`/`send`. | D2, D5 | `role_run_script` (a fake `ssh` and `chaldea` on `PATH`) |
| R4-C4 | 255 on a read verb is "unreachable", exit 1; 255 or a signal on `spawn`/`send` is exit 4 with the rerun; remote exit codes pass through. | D5 | `role_run_script` |
| R4-C5 | A mapped role in a launch context runs nothing. | D3 | `role_run_script` |
| R4-C6 | `role-continue` stops at a failed `inspect` before any spawn. | D5 | `role_continue_script` |

## 5. Risks and limits

- **Windows daemon lifetime:** a daemon started over SSH may not outlive the session (unchecked); the owner starts it at the desktop.
- **Unknown outcome:** the rerun is printed, never run automatically; a host restart in between makes it `unknown_after_crash` (409), shown as is.
- **Quoting** forbids `'` in arguments (paths with apostrophes); Mac targets follow the same rule, unverified.
- **Agent delegation across hosts** (an orchestrator role on the Mac using the Windows verifier) waits for D3's revisit.

## 6. Canonical-doc changes (with the implementation)

`architecture.md` §1 (Host-agnostic access); `mvp-design.md` §2.4 (D4); `skills/chaldea-role/SKILL.md` (hosts file, `role-run`); `README.md`.

## 7. Slices

1. **CLI flags** (D4). Complete when R4-C1 and R4-C2 pass on macOS and Windows CI and mvp §2.4 is updated.
2. **`role-run` and `role-continue` routing** (D2, D3, D5), after slice 1. Complete when R4-C3 to R4-C6 pass and §3 passes on the real hosts.
