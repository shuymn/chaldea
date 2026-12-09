# R4: Cross-Host Roles

R4 makes arch §1 scenario 3 hold (from the Mac, continue and answer the Windows verifier) with two CLI flags meaningful on one host, SSH, and the `chaldea-role` scripts.

Status: proposed. Transport is SSH (D-4c21): the owning host's `chaldea` runs under the owner's login, its token stays there, and any owner process on the Mac, agents included, can act there.

## 1. Requirements

| Requirement | Guarantee | Met by |
|---|---|---|
| Addressed by role, not host | `role-continue verifier`, `role-send verifier <text>` | The caller's hosts line (D3). |
| Registered host and checkout | Without flags, the last thread's agent and path (R2) | The hosts line; agent and path read over SSH. |
| Unreachable before dispatch | Visible failure; zero launches anywhere | A read first (D4); any failure before the write exits 1, "nothing sent"; no local `chaldea`. |
| Lost after acceptance | Unknown; same `command_id`, same host only | Exit 4 with the exact rerun (D1, D2), replayed by receipts (mvp §2.4). |
| Prompt intact (Japanese, emoji) | Exact bytes reach the owning daemon | A file (sftp), complete or failed, read by `--prompt-file`; no user text in a remote shell. |
| Localhost and grant checks | Unchanged | The remote `chaldea` uses its loopback daemon and token. |
| The answer comes back | The report reaches the caller | The printed `wait` over SSH. |

## 2. Core additions

Neither exists today, and neither knows SSH, hosts, or roles.

**D1. `--command-id <uuid>` on `spawn` and `send`.** Parsed like the other id flags (`Uuid::parse_str`). Local meaning: a caller that lost an answer (CLI killed, exit 4, script crashed) reruns without risking a second effect. Same store, token, verb, and normalized arguments replay the result; a running first attempt answers `in_progress`, retried to the cutoff; no receipt runs the command; other valid arguments get `conflict` (exit 1). CLI-resolved arguments (`@name`, defaults) can change between runs, so reruns name them. Not on `resume`: without `--launch` it reads the current launch each run, so a rerun after success conflicts.

**D2. `--prompt-file <path>` on `spawn`, `send`, and `resume`.** The request text is the file's exact bytes. Local meaning: a long or quote-heavy prompt skips the shell and command line. It is read and validated before any request (`@name` resolution and `resume`'s launch lookup included): unreadable, invalid UTF-8, or combined with `--prompt` or `send`'s text exits 2; over `MAX_PROMPT_BYTES` (256 KiB) exits as the same text inline does (1 for `send`, 2 for `spawn` and `resume`). Windows Codex takes a first prompt as an argument, so its `spawn` and `resume` stay bound by the 32,767-unit command line.

## 3. The scripts

**D3. The role-to-host map.** One line per remote role in the caller's `${XDG_CONFIG_HOME:-$HOME/.config}/chaldea-role/hosts`: `<name> <ssh-destination> <sh|powershell>` (the login shell). No file or no line means local: R2 unchanged, a reversible convention. An unreadable file, or a malformed (bad name; destination starting with `-` or holding shell metacharacters; unknown shell) or duplicate line, fails every role command before any `ssh` or local `chaldea`.

Why there: the caller needs the host before reaching anything, and may be outside any checkout.

**D4. The flow.** `role-continue` (extended) and a new `role-send <name> <text>` share a helper. Each remote step is `ssh -T <dest> <command>` and `sftp -b` with the same options (batch mode, strict host keys, `ControlPath=none`). `<command>` is built as one argument and POSIX-quoted whole when printed. For `powershell` it ends `; if ($LASTEXITCODE -is [int]) { exit $LASTEXITCODE } else { exit 1 }`: PowerShell 5.1 otherwise reports any native failure as 1 (measured), and `$LASTEXITCODE` is unset or stale if `chaldea` fails to start. Commands hold only flags, UUIDs, agent names, `'@<name>'` (PowerShell splats a bare `@name`), and `--cwd` in single quotes; a path (flag or `inspect` value) containing `'` or `"` or ending in `\` is refused.

1. **Read:** `chaldea inspect '@<name>' --json`. `role-continue` keeps R2's first-start sentinel (exit 1, empty stdout, remote stderr exactly `chaldea: no thread named <name>`, SSH diagnostics kept apart) and decides as R2; `role-send` takes the thread id.
2. **Stage:** `U` is a lowercased `uuidgen`; write the prompt to a local staging directory, `cd` there, and `put` it into the login directory as `chaldea-prompt-U.txt`.
3. **Write:** `chaldea spawn --name <name> --agent <a> --cwd '<p>' --prompt-file chaldea-prompt-U.txt --command-id U`, or `chaldea send <thread_id>` with the same two flags. Explicit ids and paths fix a rerun's arguments.
4. **Report:** print the JSON and the remote `wait --until task --input <input_id>`; remove the staged file.

Locally, `role-send` runs `chaldea send @<name> -- <text>`.

**D5. Outcomes, decided conservatively.** Apart from step 1's sentinel, remote error text is never interpreted.

| What happened | Script result |
|---|---|
| Invalid hosts file; failed read (SSH 255 included); failed put | exit 1: "`<dest>`: nothing sent", with stderr; a partial staged file is never named. |
| Write printed its result JSON | exit 0, step 4 |
| Anything else (SSH 255 included) | exit 4: "outcome unknown on `<dest>`", stderr, and the exact rerun line; the staged file stays (left behind if never rerun). |

Exit 4 also prints the remote `wait` to fill with the rerun's ids (`--input <input_id>`, or the thread alone for a `spawn` without one). After `unknown_after_crash` the owner reads `inspect`. Never a local fallback or automatic resend.

## 4. Limits

- **Missing line:** the role runs locally (R2).
- **Host lost between read and write:** unknown; the rerun is safe.
- **Refusals after the write starts** (`name_active`) report unknown.
- **Daemon crash mid-command:** `unknown_after_crash`; a restart keeps completed receipts, a restored store copy may not.
- **Staged file gone before a rerun:** exit 2, no request; the outcome stays unknown.
- **Alias retargeting:** a rerun follows the alias's current target.
- **Shell profiles** that print or change directory break the script.
- **`ssh://` destinations:** `sftp` rejects them; use aliases.
- **Setup:** `chaldea` on the SSH login's `PATH`; the daemon started at logon, not over SSH.

## 5. Acceptance criteria (real Mac and Windows host)

Real Codex or Claude Code; hosts line `verifier <windows-host> powershell`; `roles/verifier/brief.md` under `C:\w\`; an ended local `verifier` on the Mac. Checks use only `chaldea` and the scripts.

| ID | Criterion (EARS) | Check |
|---|---|---|
| R4-1 | When the owner runs `role-continue verifier --agent <agent> --cwd 'C:\w\<repo>' --prompt "verifier, start: …"` on the Mac, a `verifier` thread shall start there on Windows, and the printed wait shall return `blocked` naming `D-…`. | `inspect --json`: agent, cwd, prompt; report. |
| R4-2 | When, after that thread's confirmed death, the owner runs `role-continue verifier` alone, a new Windows thread shall start with the same agent and path and the prompt `verifier, continue`, and its wait shall return the same `D-…`. | Same as R4-1; new thread id. |
| R4-3 | When the owner runs `role-send verifier` with `D-…: <option>`, Japanese, か plus U+3099, an emoji, and `"q"`, then the printed wait, `input_created` shall hold those bytes and the wait shall return `completed`. | `inspect --json`; report. |
| R4-4 | If the Windows host or daemon is down, when the owner runs either script, it shall exit 1 stating nothing was sent, with no launch or input on either host. | Stderr; both `verifier`s. |
| R4-5 | If a write's reply is lost (an `ssh` wrapper hides the real output, exits 255), the script shall exit 4, and its pasted rerun shall return the kept ids with one effect, for `spawn` and `send`. | Hidden vs rerun output; `inspect`. |

## 6. Plan layer

| ID | Claim | Test that fails if it breaks |
|---|---|---|
| R4-C1 | Via the parser: one `--command-id` on every forced retry; absent, two runs post two ids; invalid, no request. | `agent_cmd::tests::command_id_flag` |
| R4-C2 | Same id and arguments: one effect, same result ids; changed valid arguments: `conflict`. | `supervisor_e2e::command_id_rerun_replays` |
| R4-C3 | Each verb's `--prompt-file` posts exact bytes (CRLF included); each D2 refusal makes no request. | `agent_cmd::tests::prompt_file` |
| R4-C4 | R2's cases pass; an invalid map runs neither `ssh` nor local `chaldea`. | `role_continue`; `role_remote::hosts_file` |
| R4-C5 | Shims (first-start miss, failed read, failed put, lost reply) count dispatches; the printed rerun via `sh -c` yields one effect, for both scripts. | `role_remote::outcomes` |

## 7. Checks for the implementation review

- Waits assert the report after the input, not exit 0.
- R4-3's composable sequence catches normalization before ingest.
- R4-4's local `verifier` makes a fallback observable.
- Shims cannot exercise PowerShell: before slice 2 closes, printed reruns, the guarded exit, and `--cwd` refusals run on the real Windows host.

## 8. Slices

1. **CLI flags** (D1, D2): R4-C1 to R4-C3 on macOS and Windows CI; flags listed in `supervisor.md` and `supervisor-send.md` §2.2.
2. **Scripts** (D3 to D5): R4-C4, R4-C5, §7's real-host run, `SKILL.md` updated; then R4-1 to R4-5.

## 9. Owner questions

None.
