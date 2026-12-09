# R4: Cross-Host Roles

R4 makes arch §1 scenario 3 hold: from the Mac, the owner asks the Windows verifier to continue and answers it. The core gains two CLI flags meaningful on one host; everything remote is SSH plus the `chaldea-role` scripts.

Status: proposed. Transport is SSH (owner decision D-4c21): the owning host's `chaldea` runs under the owner's SSH login, its token never leaves it, and any process running as the owner on the Mac (agents included) can act as the owner there.

## 1. Requirements

| Requirement | Guarantee | Met by |
|---|---|---|
| Addressed by role, not host | `role-continue verifier`, `role-send verifier <text>` | The hosts line (D3) maps the name to an SSH destination. |
| Runs on the role's registered host and checkout | Last thread's host, agent, path | Host from the hosts line; agent and path from the owning daemon's registration, read over SSH (R2 D6). |
| Unreachable before dispatch | Visible failure; zero launches anywhere | The script reads first (D4); any failure before the write starts exits 1, "nothing sent". No local `chaldea` runs for a mapped name. |
| Lost after acceptance | Unknown; recovered with the same `command_id` on that host only | The script exits 4 printing the exact rerun (D1, D2), which receipts replay (mvp §2.4). No automatic resend. |
| Prompt intact (Japanese, emoji) | The owning host receives the caller's exact bytes | The prompt crosses as a file (sftp), complete or failed, read by `--prompt-file` (D2); no user text crosses a remote shell. |
| Localhost and grant checks | Unchanged | The remote `chaldea` uses its own daemon on loopback and owner token. |
| The answer comes back | The role's report reaches the caller | The caller runs the printed `wait` over SSH, a read. |

## 2. Core additions

Both are CLI flags with a reason on one host; neither knows SSH, hosts, or roles, and neither exists today.

**D1. `--command-id <uuid>` on `spawn` and `send`.** Local meaning: a caller that lost a command's answer (CLI killed, exit 4, script crashed) reruns it with the same id and gets the stored result, `in_progress`, or `unknown_after_crash` (mvp §2.4), never a second effect. Other arguments under the same id get 409 `conflict` (exit 1, no effect). A non-canonical UUID is exit 2 before any request. Not on `resume`: its CLI reads the current launch each run, so a rerun after success would conflict.

**D2. `--prompt-file <path>` on `spawn`, `send`, and `resume`.** The prompt is the file's exact bytes. Local meaning: a long or quote-heavy prompt need not pass through a shell or the Windows 32,767-character command line (`MAX_PROMPT_BYTES` is 256 KiB). It is read before the first request; an unreadable file, invalid UTF-8, over `MAX_PROMPT_BYTES`, or combined with `--prompt` or `send`'s text is exit 2 with no request.

## 3. The scripts

**D3. The role-to-host map.** One line per remote role in the caller's `${XDG_CONFIG_HOME:-$HOME/.config}/chaldea-role/hosts`: `<name> <ssh-destination> <sh|powershell>`, the last naming its login shell. A name without a line is local, exactly R2. An unreadable file, or a malformed (bad name, destination starting with `-`, unknown shell) or duplicate line, fails every role command before any SSH.

Why there: the caller needs the host before reaching anything, so the map cannot live on the owning host (its daemon, `roles/<name>/`), and the caller may run outside any checkout. Agent and path stay in the owning daemon's registration (R2); the line holds only what R2 lacks. A missing line cannot launch locally: without flags `role-continue` needs a prior local thread.

**D4. The flow.** `role-continue` (R2, extended) and a new `role-send <name> <text>` share a sourced helper. For a mapped name each step is one `ssh -T <dest> '<fixed command>'` (batch mode, strict host keys, no shared connection), appending `; exit $LASTEXITCODE` for `powershell`, which otherwise reports any failing native command as 1 (measured: PowerShell 5.1 as the SSH shell). Fixed commands hold only flags, UUIDs, agent names, `'@<name>'` (PowerShell splats a bare `@name`), and a first start's `--cwd` in single quotes.

1. **Read:** `chaldea inspect '@<name>' --json`. `role-continue` decides as R2; `role-send` takes the thread id.
2. **Stage:** pick a UUID `U`, write the prompt locally, and `sftp -b` put it as `chaldea-prompt-U.txt` in the destination's login directory.
3. **Write:** `chaldea spawn --name <name> --agent <a> --cwd '<p>' --prompt-file chaldea-prompt-U.txt --command-id U`, or `chaldea send <thread_id> …` with the same two flags. `send` names the id from step 1, so a rerun matches even if the name moved.
4. **Report:** print the JSON and the remote `wait <thread_id> --until task --input <input_id>` line; remove the staged file (best effort).

Locally, `role-send` runs `chaldea send @<name> <text>` and prints the `wait`.

**D5. Outcomes, decided conservatively** (remote error text is never interpreted).

| What happened | Script result |
|---|---|
| Invalid hosts file, failed read (SSH 255 included), or failed put | exit 1: "`<dest>`: nothing sent", with remote stderr. A partial staged file names no command. |
| Write exited 0 | exit 0, step 4 |
| Write exited otherwise, SSH 255 included | exit 4: "outcome unknown on `<dest>`", remote stderr, the exact ssh line to rerun; the staged file stays. |

A rerun replays, or retries an `in_progress` first run to its cutoff; after `unknown_after_crash` the owner reads `inspect` over SSH. Never a local fallback or an automatic resend.

## 4. Limits

- **Host lost between read and write:** reported unknown though nothing may have run; the rerun is safe.
- **Refusals after the write starts** (`name_active`) are reported unknown, with their stderr.
- **Daemon replaced mid-command:** `unknown_after_crash`.
- **Store restored from a copy, or token replaced:** a rerun can run again or conflict.
- **Paths:** the script refuses a `--cwd` containing `'` or `"` or ending in `\` (PowerShell 5.1 argv quoting); non-ASCII paths are unverified.
- **Staged file deleted before a rerun:** the rerun exits 2, nothing sent.
- **Unknown outcomes leave `chaldea-prompt-*.txt` behind.**
- **Owning-host setup:** `chaldea` on the SSH login's `PATH`; the daemon started at the owner's logon, not over SSH.

## 5. Acceptance criteria (real Mac and Windows host)

Real Codex or Claude Code on Windows; hosts line `verifier <windows-host> powershell`; `roles/verifier/brief.md` in a checkout under `C:\w\`. Checks use only `chaldea` and the scripts.

| ID | Criterion (EARS) | Check |
|---|---|---|
| R4-1 | When the owner runs `role-continue verifier --agent <agent> --cwd C:\w\<repo> --prompt "verifier, start: …"` on the Mac, a thread named `verifier` shall start on Windows in that checkout, and the printed wait shall return `blocked` naming `D-…`. | Windows `inspect '@verifier' --json`: agent, cwd; Mac `inspect @verifier`: no thread. |
| R4-2 | When, after that thread ended with death confirmed, the owner runs `role-continue verifier` alone, a new thread shall start on Windows with the same agent, path, and the prompt `verifier, continue`, and report the same `D-…`. | New thread id; agent, cwd, `user_message`. |
| R4-3 | When the owner runs `role-send verifier "D-…: <option> 日本語か゚😀 \"q\""` and the printed wait, the `user_message` shall equal those bytes and the wait shall return `completed`. | `inspect --json` text; wait exit 0. |
| R4-4 | If the Windows host is offline or its daemon stopped, when the owner runs `role-continue verifier` or `role-send`, the script shall exit 1 stating nothing was sent, and no thread shall launch on either host. | Exit; both thread lists. |
| R4-5 | If the write's reply is lost (an `ssh` wrapper runs the real write, then exits 255 discarding output), the script shall exit 4 with a rerun line, and that line shall print the same `input_id` with one `user_message` on Windows. | Both outputs; `inspect --json`. |

## 6. Plan layer

| ID | Claim | Test that fails if it breaks |
|---|---|---|
| R4-C1 | `--command-id` is sent on every attempt; absent, each invocation draws a fresh id; invalid, exit 2, no request. | `agent_cmd::tests::command_id_flag` |
| R4-C2 | Two `spawn` or `send` runs with one id and the same arguments make one effect and print one result; other arguments get `conflict`. | `supervisor_e2e::command_id_rerun_replays` |
| R4-C3 | `--prompt-file` sends exact bytes (CRLF, combining marks, emoji); each D2 refusal exits 2 with zero requests. | `agent_cmd::tests::prompt_file` |
| R4-C4 | An unmapped name behaves as R2; an invalid hosts file fails before any `ssh`. | `role_continue` cases unchanged; `role_remote::hosts_file` |
| R4-C5 | With `ssh`/`sftp` shims (an `sh` destination, the test daemon), a failed read or put exits 1 with zero POSTs; a failed write exits 4 and its rerun yields one effect. | `role_remote::outcomes` |

## 7. Slices

1. **CLI flags** (D1, D2): R4-C1 to R4-C3 pass on macOS and Windows CI; `supervisor.md` §2.2 and `supervisor-send.md` §2.2 list the flags.
2. **Scripts** (D3 to D5), after slice 1: R4-C4 and R4-C5 pass; `skills/chaldea-role/SKILL.md` documents the hosts line and `role-send`; then R4-1 to R4-5 on the real hosts.

## 8. Owner questions

None.
