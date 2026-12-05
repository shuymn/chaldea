# X2c: Packaged-App Escape from the Launch Job (main path)

On a real Windows 11 host, mvp P-3 failed with Claude Code 2.1.332: the stop answered `confirmed_within_deadline: true`, and 5 s later the PowerShell 7 Claude's shell tool started through a member `cmd.exe` was alive. X2c makes a Windows stop end such processes.

## 1. Cause

Windows places a process created from a packaged (MSIX) executable, at creation, in another job, outside the creator's, although Chaldea's job sets only `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`sys::set_job_limit` with `sys::KILL_ON_JOB_CLOSE`) and admits no breakaway (D5). A probe job's child started the target:

- `pwsh` through its alias (from `CreateProcessW`, `cmd /c`, Windows PowerShell 5) or its `WindowsApps` path, and `winget`: each was in another job with its package identity, reported the member as parent with a later creation time, survived the job's close, and ended by `TerminateProcess` on a handle, even created suspended.
- `AssignProcessToJobObject` on it failed (`ERROR_ACCESS_DENIED`); a child it started was in no job.
- `PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY` on the child (every flag combination) changed nothing; `UpdateProcThreadAttribute` documents it as "relevant only to win32 applications that have been converted to UWP packages by using the Desktop Bridge".

So pty-windows §2.5 "a process created by a member is a member" (W11) fails here, and the proof (`windows/kill.rs` `kill_tree`) counts only the job and `extra`.

## 2. Decisions

**D1. The Windows kill engine walks the process list.** In the Windows backend (`WindowsChild::kill_tree`); `JobOs::snapshot` is one deadline-aware Toolhelp census (`sys::process_snapshot_until`). FakePty, macOS, and `PtyRuntime` are unchanged.

*Parents.* Every walk's parents: the leader (the handle `WindowsChild` keeps); every job member this call verified (listed at each walk, opened, membership and creation time read on that handle, held to the call's end, so a member that left the job stays a parent); and every *found* process in `KillState.held` from this or an earlier call (tagged found). Nothing else is kept across calls.

*A walk* proceeds in waves. A wave's candidates are the snapshot's rows whose `ppid` is a parent's pid, that are not parents, in any row order; reserved pids (0, 4, the daemon's) are skipped. Each is opened as `open_verified` does (`open_verified`, query-and-wait on `ERROR_ACCESS_DENIED`), then one post-open snapshot serves the whole wave and is the next wave's snapshot. A candidate is ignored when it is in Chaldea's job, created before its parent, or reported with another parent by the post-open snapshot; it is gone when its open fails with `ERROR_INVALID_PARAMETER` or the post-open snapshot lacks it, and that snapshot lists no row reporting it as parent (else it stays unresolved). An opened candidate whose reads fail is gone or unresolved by that snapshot; a member, by the first. Otherwise it is found: its handle joins `held`, which termination reaches (`terminate_held`), and it is a parent for the next wave.

*Where.* (1) The opening check walks before it may return `AlreadyDead`. (2) Unless (1) walked, one pre-kill walk before `terminate_job`, cut off at half the remaining budget. (3) A proof round whose count reads 0 and whose handles are all signalled walks; a find is progress. Every native call, Toolhelp's included, checks the clock first (pty-windows §2.5).

*Proof.* `tree_dead: true` also needs a clean walk started after the count read 0 and the leader and every held process were seen signalled. Members counted out have stopped (pty-windows §2.5 "Bound") and ended processes create nothing, so it sees every live reported child. `proved_at` is read when it completes. A signalled found handle is skipped by `terminate()` and released only after such a walk.

*Fail closed* (`tree_dead: false`, method `windows_job_incomplete`) for: a failed or cut-off walk, latched for the call, which keeps terminating; a candidate or member whose open, membership, or creation time fails while it is not gone, or a candidate otherwise matching whose creation time equals its parent's (never terminated), each an `unresolved` survivor; a find opened without terminate rights, or not seen signalled by the deadline (`TerminateProcess` is asynchronous), a survivor through `held`.

**D2. The guarantee is verified reported ancestry.** A row's `ppid` is the reported parent's pid, never updated (`sys::SnapshotEntry::ppid`). A held parent's pid names it from its creation on, so a candidate created strictly later that reports it is its reported child; one created earlier belongs to an older owner. The second snapshot, taken while the candidate's handle reserves its pid, reads the opened process's reported parent. Termination goes through that handle only. Nothing is terminated that is not a verified reported descendant, created strictly after its parent, of the leader or a member, under valid creation-time ordering (§6).

**D3. Reports.** `KillReport` gains `outside: Vec<ProcessIdentity>`, this call's found processes, empty on macOS and FakePty; it is log-only, in the kill task's `kill call` line (`supervisor/ops.rs`). A survivor among them reaches `close` evidence as `unresolved` (`close_evidence`). Replies, events, and evidence schema are unchanged. The 5 s rule applies unchanged (`docs/design/supervisor.md` §2.3 Stop step 5, L-9): `proved_at` at or before `RequestStart` + 5 s is exit 0, an accepted later proof exit 4, none by the kill's submission + 12 s exit 1.

**D4. Crash recovery is unchanged.** After a crash no old parent is held, so no walk is safe; outside-job processes without a usable recorded identity stay P-18's exception, `unrecorded_job_and_outside_job` (`docs/design/supervisor-recovery.md` RD9, L-2). Discovery writes no records.

*Rejected:* continuous scanning (serves only orphans and crash recovery); assigning finds to the job (refused); a documented limit; the desktop app policy (§1); a pre-kill fixed-point loop (starves `terminate_job`).

## 3. Acceptance criteria

| ID | Criterion | Check |
|---|---|---|
| X2c-1 | When a stop is run for a Windows launch whose leader or member started a process Windows placed outside the job, the stop shall end it and its live reported descendants, and be confirmed only by a clean walk after all ended. | Unit: synthetic `JobOs` (member → outside child → grandchild, reverse row order, a pid replaced before an open; a member leaving the job list while its child lives); real host: P-3 |
| X2c-2 | If the leader has exited and the job is empty while an outside child of the leader lives, then the opening check shall not report `AlreadyDead`. | Unit |
| X2c-3 | If a walk fails or is cut off, a candidate or member is unreadable, a candidate's creation time equals its parent's, or a found process cannot be terminated or never signals, then the call shall report `tree_dead: false`, `windows_job_incomplete`. | Unit, each injected; pre-kill budget exhausted; `TerminateProcess` succeeding with no signal |
| X2c-4 | If a candidate is in the job, created before its parent, reported with another parent by the post-open snapshot, or gone mid-walk, then the kill shall neither terminate it nor count it a survivor. | Unit; real host: P-3's unrelated witness |
| X2c-5 | When a call finds a process and ends without proof, a later call shall walk from it. | Unit: the outside process found and pinned, a later scan failing, then an empty-job close |
| X2c-6 | When a stop of a tree wholly inside the job succeeds, its report shall equal today's apart from an empty `outside`. | Existing `windows/kill.rs` units; Windows CI tree-kill tests (CL-16) |

**Real-host check (P-3, Claude).** Store PowerShell 7; a Claude thread with a project MCP sleeper whose shell tool runs `pwsh -NoProfile -Command Start-Sleep 600` in the background; an unrelated sleep. Before the stop, attest the `pwsh`'s package identity, its parent's membership, and that it is outside the job; then record the reply (`confirmed_within_deadline: true`, exit 0), `outside`, and after 5 s every tree witness gone, the unrelated one alive.

## 4. Tests

- **Engine units** (`windows/kill.rs`, every OS), scripted snapshots: X2c-1 to X2c-5, the clock rules, and busy and expired paths taking no snapshot.
- **Windows CI** (`windows/tests.rs`): a real in-job tree's stop finds nothing (X2c-6).
- **The escape itself** needs a packaged executable, which the tests do not rely on `windows-latest` having (its `pwsh` comes from an MSI). It is tested through injected snapshots; the real case is the real-host check.

## 5. Invariants kept

State only from explicit events; OS differences in `crates/pty-runtime`; termination only through the job and self-verified handles; no breakaway, process, or command added.

## 6. Risks and limits

- **Late creation:** a member created after the pre-kill member list that starts a packaged process before termination reaches it is no parent; that process survives unreported.
- **Orphans:** a process whose parent ended before a walk saw that parent (in the member list or a snapshot) is not taken; it survives, and the stop can still be confirmed. A parent gone at its open, or unreadable, whose child the next snapshot lists leaves the proof unresolved, so a visible child never gets a false proof without pid reuse before the open.
- **Store PowerShell 7** is the common orphan's parent. Windows creates the Microsoft Store (MSIX) `pwsh.exe` (under `C:\Program Files\WindowsApps\Microsoft.PowerShell_*`, reached through the `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` alias) outside the job, and a process it starts (a background `Start-Process`) in no job; that pwsh lives about 200 ms, so a CLI shell tool's child usually outlives it before the stop (a live one is found). Any packaged app a command starts that then exits behaves the same. The MSI PowerShell 7 (`C:\Program Files\PowerShell\7\pwsh.exe`) and Windows PowerShell 5.1 are unpackaged and stay contained. Codex and Claude Code run the first `pwsh` on `PATH` (each tries `C:\Program Files\PowerShell\7` only when none is), and the MSI installer appends its folder after `...\Microsoft\WindowsApps`; so a Windows host installs the newest MSI release, puts its folder before `...\Microsoft\WindowsApps` in `PATH` (or turns off the `pwsh.exe` App execution alias), and starts the daemon from a shell with that `PATH`, since the CLIs inherit the daemon's environment. Check: the first line of `where.exe pwsh`, `(Get-Command pwsh).Source`, or `$PSHOME` inside pwsh is not under `WindowsApps`.
- **Reported parent:** a creator can set another (`PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`): a process reporting a launch process is treated as its descendant; one a member created under another parent is missed.
- **Clock rollback:** creation times are wall-clock UTC; after a step back, an old child of a pid's previous owner can look newer than the parent.
